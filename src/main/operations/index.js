const { createContext, createEvents } = require('./context')
const { createRoots } = require('./roots')
const { createEnrichment } = require('./enrichment')
const { libraryOperations } = require('./libraries')
const { itemOperations } = require('./items')
const { editOperations } = require('./edits')

// Everything the app can be asked to do, by concern, as plain functions. Nothing
// in here knows about Electron: `host` is what a window would provide, and
// `events` is where progress goes.

// What the operations share. Each takes from it by name what it needs.
function createShared({ db, work, host, events }) {
  const context = createContext({ db, work, host, events })
  return { ...context, ...createRoots(context), ...createEnrichment(context) }
}

// One flat object of functions, called what the preload calls them. `shared` is
// passed in only for the handlers in `ipc/` that still register themselves:
// they and these have to agree about what is running.
function createOperations({ db, work, host, events = createEvents(), shared = createShared({ db, work, host, events }) }) {
  return { ...libraryOperations(shared), ...itemOperations(shared), ...editOperations(shared) }
}

module.exports = { createOperations, createShared, createEvents }
