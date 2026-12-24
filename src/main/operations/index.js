const { createContext, createEvents } = require('./context')
const { createRoots } = require('./roots')
const { createEnrichment } = require('./enrichment')
const { libraryOperations } = require('./libraries')
const { itemOperations } = require('./items')
const { editOperations } = require('./edits')
const { scanOperations } = require('./scans')
const { moveOperations } = require('./moves')

// Everything the app can be asked to do, by concern, as plain functions. Nothing
// in here knows about Electron: `host` is what a window would provide, and
// `events` is where progress goes.

// What the operations share. Each takes from it by name what it needs.
function createShared({ db, work, host, events }) {
  const context = createContext({ db, work, host, events })
  return { ...context, ...createRoots(context), ...createEnrichment(context) }
}

// One flat object of functions, called what the preload calls them. Four have no
// channel: `checkAllInterrupted` is asked once at startup, `scanState` is for
// whoever cannot follow the events, and `getTallies` and `getItem` are for agents.
function createOperations({ db, work, host, events = createEvents() }) {
  const shared = createShared({ db, work, host, events })
  return {
    ...libraryOperations(shared), ...itemOperations(shared), ...editOperations(shared),
    ...scanOperations(shared), ...moveOperations(shared),
  }
}

module.exports = { createOperations, createEvents }
