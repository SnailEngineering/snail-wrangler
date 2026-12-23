// What each library is in the middle of, from the events the main process sends.
//
// Libraries work independently, so an event is about the library and the scan
// it names and not about whichever one is open. Everything is kept under those
// ids, and the review screen reads out its own. That also covers an event that
// arrives before the scan it belongs to has been opened, and the last word of a
// run that a rescan replaced.
//
//   walks     libraries being walked or having their tags read. An entry is
//             there from the click to `scan:settled`, whichever screen is open
//   lookups   by scan
//   outcomes  what a library has to say about the last thing asked of it: an
//             error, or what a partial scan found. Kept until it is dismissed
//             or the library is scanned again, since nobody may be looking
//   interrupted  what a batch of moves that was cut short came to, by library.
//             Kept until it is dismissed, a scan or not
export const NO_PROGRESS = { walks: {}, lookups: {}, outcomes: {}, interrupted: {} }

const without = (map, key) => {
  const { [key]: _, ...rest } = map
  return rest
}

// scan:progress
export const walked = (state, event) =>
  ({ ...state, walks: { ...state.walks, [event.libraryId]: { ...state.walks[event.libraryId], ...event } } })

export const walkStarted = (state, libraryId) => ({
  ...dismissed(state, libraryId),
  walks: { ...state.walks, [libraryId]: {} },
})

// Cancel has been pressed. The walk ends once its last read comes back, which
// on a share that has gone away can take a while.
export const walkStopping = (state, libraryId) =>
  (isWalking(state, libraryId) ? walked(state, { libraryId, stopping: true }) : state)

// scan:settled
export const walkSettled = (state, { libraryId, error = null, partial = null }) => ({
  ...state,
  walks: without(state.walks, libraryId),
  outcomes: error || partial
    ? { ...state.outcomes, [libraryId]: { error, partial } }
    : without(state.outcomes, libraryId),
})

// Anything else asked of a library that did not work: a move, a check of its
// folder. A walk it may be in is left alone.
export const failed = (state, libraryId, error) =>
  ({ ...state, outcomes: { ...state.outcomes, [libraryId]: { error, partial: null } } })

export const dismissed = (state, libraryId) => ({ ...state, outcomes: without(state.outcomes, libraryId) })

// The call that asked for a scan was rejected: it was refused before it began, or
// it failed, and then the event has usually said so already.
export const walkRefused = (state, libraryId, error) =>
  (isWalking(state, libraryId) ? walkSettled(state, { libraryId, error }) : state)

// A window opened while the app was already working knows only what the cards
// say is being walked.
export const resumed = (state, cards) => ({
  ...state,
  walks: { ...Object.fromEntries(cards.filter(c => c.walking).map(c => [c.id, {}])), ...state.walks },
  interrupted: { ...Object.fromEntries(cards.filter(c => c.interrupted).map(c => [c.id, c.interrupted])), ...state.interrupted },
})

// library:reconciled
export const reconciled = (state, { libraryId, interrupted }) =>
  ({ ...state, interrupted: { ...state.interrupted, [libraryId]: interrupted } })
export const interruptedSeen = (state, libraryId) =>
  ({ ...state, interrupted: without(state.interrupted, libraryId) })

export const isWalking = (state, libraryId) => libraryId in state.walks

// What the home screen's card says about a walk, or null when there is none.
export function walkStatus(state, libraryId) {
  const walk = state.walks[libraryId]
  if (!walk) return null
  return { label: walk.stopping ? 'Stopping…' : 'Scanning…', message: walk.message ?? 'Starting…' }
}

// Numbers the requests made of each library, so that whatever one of them ends
// in can be ignored once another has been made. Answers, per request, whether it
// is still the newest.
export function latestCalls() {
  const newest = new Map()
  return key => {
    const mine = (newest.get(key) ?? 0) + 1
    newest.set(key, mine)
    return () => newest.get(key) === mine
  }
}

const NOTHING = { error: null, partial: null }
export const outcomeFor = (state, libraryId) => state.outcomes[libraryId] ?? NOTHING

const withLookup = (state, scanId, entry) => ({ ...state, lookups: { ...state.lookups, [scanId]: entry } })

// metadata:item
export const lookedUp = (state, { libraryId, scanId, done, total }) =>
  withLookup(state, scanId, { libraryId, progress: { done, total }, finished: null })

// metadata:done
export const lookupsDone = (state, { libraryId, scanId, ...finished }) =>
  withLookup(state, scanId, { libraryId, progress: null, finished })

// A library whose scans have been discarded, or that has been removed.
export const forgotten = (state, libraryId) => ({
  interrupted: without(state.interrupted, libraryId),
  outcomes: without(state.outcomes, libraryId),
  walks: without(state.walks, libraryId),
  lookups: Object.fromEntries(Object.entries(state.lookups).filter(([, l]) => l.libraryId !== libraryId)),
})

// What the open library shows. `scan` is what the main process said when the
// scan was opened; what has been heard about it since is laid over that.
export function progressFor(state, libraryId, scan) {
  const lookup = scan ? state.lookups[scan.scanId] : null
  const walk = state.walks[libraryId]
  return {
    scanProgress: walk?.message ? walk : null,
    enrichProgress: lookup?.progress ?? null,
    scanInfo: scan?.scan ? { ...scan.scan, ...lookup?.finished } : null,
  }
}
