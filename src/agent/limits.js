// How much an agent may ask for, so that one going round in circles does not get
// its user turned away by a provider, or a share read over and over. The numbers
// are the caller's: nobody else is using a sandbox, so it has none.

const IN_APP = { searchesAtOnce: 1, searchesPerMinute: 20, suggestionsPerMinute: 60, scansAtOnce: 1, minutesBetweenScans: 10, secondsBetweenFolders: 5 }
const NONE = {}

const MINUTE = 60 * 1000
const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`

function createLimits({
  searchesAtOnce = Infinity, searchesPerMinute = Infinity, suggestionsPerMinute = Infinity, scansAtOnce = Infinity, minutesBetweenScans = 0,
  secondsBetweenFolders = 0,
} = {}, now = () => performance.now()) {
  let searching = 0
  const searches = perMinute(searchesPerMinute, 'lookup')
  const suggestions = perMinute(suggestionsPerMinute, 'suggestion', ' made or withdrawn')
  // Libraries an agent began to scan, and when it last scanned the whole of each.
  const scanning = new Set()
  const scannedWhole = new Map()
  // And when a scan of one folder of it was last over.
  const scannedFolder = new Map()

  // Counts one more of something, or refuses it.
  function perMinute(most, noun, how = '') {
    let recent = []
    return () => {
      recent = recent.filter(at => now() - at < MINUTE)
      if (recent.length >= most) {
        const wait = Math.ceil((recent[0] + MINUTE - now()) / 1000)
        throw new Error(`That is ${count(most, noun)}${how} in a minute, which is the most there may be. Try again in ${count(wait, 'second')}.`)
      }
      recent.push(now())
    }
  }

  // Runs one request to a provider, or refuses to.
  async function search(ask) {
    if (searching >= searchesAtOnce) throw new Error('Another lookup is still running. Wait for its answer.')
    searches()
    searching++
    try {
      return await ask()
    } finally {
      searching--
    }
  }

  // Counts a scan as begun, or refuses it. Answers what to call when its walk is over,
  // and how to take it back if it came to nothing. `isRunning` says whether a library is being scanned.
  function scan(libraryId, { whole, isRunning }) {
    for (const id of scanning) if (!isRunning(id)) scanning.delete(id)
    if (scanning.size >= scansAtOnce) throw new Error('A scan an agent started is still running in another library. Wait for it to finish.')
    const last = scannedWhole.get(libraryId)
    const wait = last == null ? 0 : last + minutesBetweenScans * MINUTE - now()
    if (whole && wait > 0) {
      throw new Error(`An agent scanned this library less than ${count(minutesBetweenScans, 'minute')} ago. Try again in ${count(Math.ceil(wait / MINUTE), 'minute')}, or scan one folder of it.`)
    }
    const rest = whole || !scannedFolder.has(libraryId) ? 0 : scannedFolder.get(libraryId) + secondsBetweenFolders * 1000 - now()
    if (rest > 0) throw new Error(`An agent has only just scanned a folder of this library. Try again in ${count(Math.ceil(rest / 1000), 'second')}.`)
    scanning.add(libraryId)
    if (whole) scannedWhole.set(libraryId, now())
    const before = scannedFolder.get(libraryId)
    const restore = (map, value) => (value == null ? map.delete(libraryId) : map.set(libraryId, value))
    return {
      walked: () => { if (!whole) scannedFolder.set(libraryId, now()) },
      takeBack() {
        scanning.delete(libraryId)
        if (whole) restore(scannedWhole, last)
        else restore(scannedFolder, before)
      },
    }
  }

  // Whether anything comes of it or not: finding out is most of the work.
  return { search, scan, suggestion: suggestions }
}

module.exports = { createLimits, IN_APP, NONE }
