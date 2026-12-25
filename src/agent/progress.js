// How a library's scan is getting on, for whoever asks now and then.
//
// What is running is asked of the operations, never worked out from the last event:
// a stopped scan's end can arrive in the middle of the next one's walk, a scan that
// finds nothing has its lookups over before its walk, and a scan that is discarded
// says nothing at all. The events are for what nobody else keeps: how far it has
// got since that was last written down, and why it failed.

const SAYS = {
  walking: 'Walking the library.',
  looking_up: 'Finding out what each item is. What has been looked up can be read already.',
  stopping: 'It was stopped, and is waiting for its last answer.',
  done: 'The scan is done.',
  failed: 'It could not be finished, and last_error says why. Any items are from the last scan that was stored.',
  stopped: 'It was stopped before it was done. Any items are from the last scan that was stored.',
  never_scanned: 'This library has not been scanned yet.',
}

function createProgress(operations, events) {
  // Which scan is a library's newest. The id of one that is discarded is given to
  // the next, as a removed library's is, so when each was made goes with it.
  function key(libraryId) {
    const library = operations.listLibraries().find(l => l.id === libraryId)
    const scan = operations.getScan(libraryId)
    return [library?.createdAt, library?.rootPath, scan?.scanId, scan?.scannedAt].join('\0')
  }

  const notes = new Map()
  const noteFor = libraryId => {
    if (!notes.has(libraryId)) notes.set(libraryId, { message: null, before: null, ended: null, lookups: new Map() })
    return notes.get(libraryId)
  }

  // `ended` is how the last walk ended when it stored nothing, and stands for as
  // long as the newest scan is the one there was then. A walk that was cancelled
  // settles as one that went well does, whoever started it, but leaves the newest
  // scan the one it was `before`.
  const end = (libraryId, phase, error = null) => {
    noteFor(libraryId).ended = { phase, error, scan: key(libraryId) }
  }

  const heard = {
    'scan:progress'({ libraryId, phase, message }) {
      const note = noteFor(libraryId)
      note.message = message
      if (phase === 'scanning') note.before = key(libraryId)
      // Of scans before this one. A walk's last word is said once its scan has an id.
      if (phase !== 'done') note.lookups.clear()
    },
    'scan:settled'({ libraryId, error }) {
      const note = noteFor(libraryId)
      note.ended = null
      if (error) end(libraryId, 'failed', error)
      else if (note.before === key(libraryId)) end(libraryId, 'stopped')
      note.before = null
    },
    'metadata:item'({ libraryId, scanId, item, done, total }) {
      const { lookups } = noteFor(libraryId)
      lookups.set(scanId, { done, total, error: item.lookupError ?? lookups.get(scanId)?.error ?? null, failed: false })
    },
    'metadata:done'({ libraryId, scanId, analysed, discovered, error }) {
      const { lookups } = noteFor(libraryId)
      lookups.set(scanId, { done: analysed, total: discovered, error: error ?? lookups.get(scanId)?.error ?? null, failed: !!error })
    },
  }
  const close = events.on((channel, data) => heard[channel]?.(data))

  function phaseOf(state, ended, scan, lookups) {
    if (state.walking) return 'walking'
    if (state.lookingUp) return 'looking_up'
    if (state.stopping) return 'stopping'
    if (ended) return ended.phase
    if (!scan) return 'never_scanned'
    if (lookups?.failed) return 'failed'
    return scan.scan.enriching || scan.scan.cancelled ? 'stopped' : 'done'
  }

  function of(libraryId) {
    const state = operations.scanState(libraryId)
    const scan = operations.getScan(libraryId)
    const note = noteFor(libraryId)
    const ended = note.ended?.scan === key(libraryId) ? note.ended : null
    const lookups = scan ? note.lookups.get(scan.scanId) : null
    const phase = phaseOf(state, ended, scan, lookups)
    // The newest scan is not the one being told about while another is walking, nor
    // when that came to nothing.
    const own = phase !== 'walking' && phase !== ended?.phase && scan ? scan : null
    return {
      phase,
      message: (phase === 'walking' && note.message) || SAYS[phase],
      done: own && (lookups?.done ?? own.scan.analysed),
      total: own && (lookups?.total ?? own.scan.discovered),
      lastError: own ? lookups?.error ?? null : phase === ended?.phase ? ended.error : null,
      scannedAt: scan?.scannedAt ?? null,
      left: own?.scan ?? null,
    }
  }

  return { of, close }
}

module.exports = { createProgress }
