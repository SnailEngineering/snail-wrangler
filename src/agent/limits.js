// How much an agent may ask for, so that one going round in circles does not get
// its user turned away by a provider, or a share read over and over. The numbers
// are the caller's: nobody else is using a sandbox, so it has none.

const IN_APP = { searchesAtOnce: 1, searchesPerMinute: 20, scansAtOnce: 1, minutesBetweenScans: 10 }
const NONE = {}

const MINUTE = 60 * 1000
const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`

function createLimits({
  searchesAtOnce = Infinity, searchesPerMinute = Infinity, scansAtOnce = Infinity, minutesBetweenScans = 0,
} = {}, now = () => performance.now()) {
  let searching = 0
  let recent = []
  // Libraries an agent began to scan, and when it last scanned the whole of each.
  const scanning = new Set()
  const scannedWhole = new Map()

  // Runs one request to a provider, or refuses to.
  async function search(ask) {
    if (searching >= searchesAtOnce) throw new Error('Another lookup is still running. Wait for its answer.')
    recent = recent.filter(at => now() - at < MINUTE)
    if (recent.length >= searchesPerMinute) {
      const wait = Math.ceil((recent[0] + MINUTE - now()) / 1000)
      throw new Error(`That is ${count(searchesPerMinute, 'lookup')} in a minute, which is the most there may be. Try again in ${count(wait, 'second')}.`)
    }
    recent.push(now())
    searching++
    try {
      return await ask()
    } finally {
      searching--
    }
  }

  // Counts a scan as begun, or refuses it. Answers how to take that back, for one
  // that came to nothing. `isRunning` says whether a library is being scanned.
  function scan(libraryId, { whole, isRunning }) {
    for (const id of scanning) if (!isRunning(id)) scanning.delete(id)
    if (scanning.size >= scansAtOnce) throw new Error('A scan an agent started is still running in another library. Wait for it to finish.')
    const last = scannedWhole.get(libraryId)
    const wait = last == null ? 0 : last + minutesBetweenScans * MINUTE - now()
    if (whole && wait > 0) {
      throw new Error(`An agent scanned this library less than ${count(minutesBetweenScans, 'minute')} ago. Try again in ${count(Math.ceil(wait / MINUTE), 'minute')}, or scan one folder of it.`)
    }
    scanning.add(libraryId)
    if (whole) scannedWhole.set(libraryId, now())
    return function takeBack() {
      scanning.delete(libraryId)
      if (!whole) return
      if (last == null) scannedWhole.delete(libraryId)
      else scannedWhole.set(libraryId, last)
    }
  }

  return { search, scan }
}

module.exports = { createLimits, IN_APP, NONE }
