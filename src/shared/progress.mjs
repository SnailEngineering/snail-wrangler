// What each library is in the middle of, from the events the main process sends.
//
// Libraries work independently, so an event is about the library and the scan
// it names and not about whichever one is open. Everything is kept under those
// ids, and the review screen reads out its own. That also covers an event that
// arrives before the scan it belongs to has been opened, and the last word of a
// run that a rescan replaced.
export const NO_PROGRESS = { walks: {}, lookups: {} }

const without = (map, key) => {
  const { [key]: _, ...rest } = map
  return rest
}

// scan:progress
export const walked = (state, event) =>
  ({ ...state, walks: { ...state.walks, [event.libraryId]: event } })

export const walkStarted = (state, libraryId) => ({ ...state, walks: without(state.walks, libraryId) })

const withLookup = (state, scanId, entry) => ({ ...state, lookups: { ...state.lookups, [scanId]: entry } })

// metadata:item
export const lookedUp = (state, { libraryId, scanId, done, total }) =>
  withLookup(state, scanId, { libraryId, progress: { done, total }, finished: null })

// metadata:done
export const lookupsDone = (state, { libraryId, scanId, ...finished }) =>
  withLookup(state, scanId, { libraryId, progress: null, finished })

// A library whose scans have been discarded, or that has been removed.
export const forgotten = (state, libraryId) => ({
  walks: without(state.walks, libraryId),
  lookups: Object.fromEntries(Object.entries(state.lookups).filter(([, l]) => l.libraryId !== libraryId)),
})

// What the open library shows. `scan` is what the main process said when the
// scan was opened; what has been heard about it since is laid over that.
export function progressFor(state, libraryId, scan) {
  const lookup = scan ? state.lookups[scan.scanId] : null
  return {
    scanProgress: state.walks[libraryId] ?? null,
    enrichProgress: lookup?.progress ?? null,
    scanInfo: scan?.scan ? { ...scan.scan, ...lookup?.finished } : null,
  }
}
