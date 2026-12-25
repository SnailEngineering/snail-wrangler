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
  const enrichment = createEnrichment(context)
  // What the lookups have found is on show before it is written. Written after an item
  // was decided about, or had moved, it would undo that or miss it, so it goes first.
  // Also of a run that a new scan has just stopped, whose last lookup was on its way.
  function flushLibrary({ id }) {
    for (const run of context.unfinished) if (run.libraryId === id) enrichment.flush(run)
  }
  return {
    ...context, ...createRoots(context), ...enrichment, flushLibrary,
    libraryOfNewest(...asked) {
      const library = context.libraryOfNewest(...asked)
      flushLibrary(library)
      return library
    },
  }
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
