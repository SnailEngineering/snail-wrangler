const { createDiskWork } = require('./disk-work')
const { createContext } = require('./ipc/context')
const { createRoots } = require('./ipc/roots')
const { createEnrichment } = require('./ipc/enrichment')
const { registerLibraries } = require('./ipc/libraries')
const { registerScans } = require('./ipc/scans')
const { registerItems } = require('./ipc/items')
const { registerEdits } = require('./ipc/edits')
const { registerMoves } = require('./ipc/moves')

// Every handler the window can call, by concern, in `ipc/`. Each is given what
// they share, and takes from it by name what it needs.

// `windowFor` is a function answering the window that is open right now, or a
// single window. Handlers are registered once per process, but on macOS the
// window is not: closing it leaves the app running, and the Dock makes a new
// one. Anything that closed over the first window would be talking to a
// destroyed object from then on — an execute would have written its plan to
// moves.log and then thrown on its first progress update.
function registerHandlers(windowFor, db, { work = createDiskWork() } = {}) {
  const context = createContext({ windowFor, db, work })
  const app = { ...context, ...createRoots(context), ...createEnrichment(context) }

  registerLibraries(app)
  registerScans(app)
  registerItems(app)
  registerEdits(app)
  const { checkAllInterrupted } = registerMoves(app)
  return { checkAllInterrupted }
}

module.exports = { registerHandlers }
