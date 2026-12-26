const { createContext, createEvents } = require('./context')
const { createRoots } = require('./roots')
const { createEnrichment } = require('./enrichment')
const { createCopies } = require('./copies')
const { libraryOperations } = require('./libraries')
const { itemOperations } = require('./items')
const { editOperations } = require('./edits')
const { scanOperations } = require('./scans')
const { moveOperations } = require('./moves')
const { suggestionOperations } = require('./suggestions')
const { clutterOperations } = require('./clutter')
const { artOperations } = require('./art')
const { storageOperations } = require('./storage')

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
    ...context, ...createRoots(context), ...enrichment, ...createCopies(context), flushLibrary,
    libraryOfNewest(...asked) {
      const library = context.libraryOfNewest(...asked)
      flushLibrary(library)
      return library
    },
  }
}

// One flat object of functions, called what the preload calls them. Eight have no
// channel: `checkAllInterrupted` is asked once at startup, `scanState` is for
// whoever cannot follow the events, and `getTallies`, `getItem`, `heldRecord`,
// `previewCorrection`, `suggest` and `withdraw` are for agents.
function createOperations({ db, work, host, events = createEvents() }) {
  const shared = createShared({ db, work, host, events })
  const { suggestedItems, ...items } = itemOperations(shared)
  const { correctionFor, ...edits } = editOperations(shared)
  return {
    ...libraryOperations(shared), ...items, ...edits, ...scanOperations(shared), ...moveOperations(shared),
    ...clutterOperations(shared), ...artOperations(shared), ...storageOperations(shared),
    // Accepting one is an approval, an edit or a choice of copy like any other.
    ...suggestionOperations({ ...shared, ...items, ...edits, correctionFor, suggestedItems }),
  }
}

module.exports = { createOperations, createEvents }
