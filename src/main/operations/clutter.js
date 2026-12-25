const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const session = require('../session')
const disk = require('../disk-writes')
const { findJunk, junkSize, kindOf } = require('../os-junk')
const { isInsideRoot } = require('../paths')

// Clearing away what operating systems leave in a library's folders. The only thing in
// the app that deletes a file the owner can see, so it deletes what was listed and
// nothing else, and only once it has been asked to.
function clutterOperations(app) {
  const { db, work, events, assertNotWalking } = app

  // What was last listed, by library. The window is given a token for it and not asked
  // for paths, so nothing it sends can name a file to delete.
  const listed = new Map()
  // The newest look at each library. An older one still going stops.
  const looking = new Map()

  function libraryNamed(libraryId) {
    const library = session.libraryOr(db, libraryId)
    if (!library) throw new Error('no library to clean up')
    return library
  }

  const say = (libraryId, phase, done, total = null) => events.emit('clutter:progress', { libraryId, phase, done, total })

  // Answers null where a newer look has taken over, or it was stopped.
  async function findClutter(libraryId) {
    const library = libraryNamed(libraryId)
    work.assertIdle(library)
    const mine = {}
    looking.set(library.id, mine)
    listed.delete(library.id)
    const isCancelled = () => looking.get(library.id) !== mine
    let found
    try {
      found = await findJunk(library.rootPath, {
        isCancelled,
        onProgress: ({ visited, found: n }) => { if (visited % 50 === 0) say(library.id, 'looking', n) },
      })
    } catch (err) {
      if (isCancelled()) return null
      looking.delete(library.id)
      throw new Error(`"${library.name}" could not be read (${err.code ?? err.message}). If it lives on a NAS, check it is mounted.`)
    }
    if (isCancelled()) return null
    looking.delete(library.id)

    const { files, unread } = found
    const token = crypto.randomUUID()
    listed.set(library.id, { token, root: library.rootPath, files })
    const kinds = new Map()
    for (const { rel, size } of files) {
      const name = kindOf(path.basename(rel))
      const kind = kinds.get(name) ?? { name, count: 0, bytes: 0 }
      kinds.set(name, { name, count: kind.count + 1, bytes: kind.bytes + size })
    }
    return {
      token, unread,
      count: files.length,
      bytes: files.reduce((sum, f) => sum + f.size, 0),
      kinds: [...kinds.values()].sort((a, b) => b.count - a.count),
      files: files.map(f => f.rel),
    }
  }

  function stopFindingClutter(libraryId) {
    looking.delete(libraryId)
    return true
  }

  // Deletes what `findClutter` listed under this token. Each file is looked at again
  // first: a list can be an hour old.
  async function deleteClutter(libraryId, token) {
    const library = libraryNamed(libraryId)
    assertNotWalking(library, 'cleaning it up')
    return work.run({ libraryId: library.id, libraryName: library.name, kind: 'clean' }, async job => {
      const list = listed.get(library.id)
      if (!list || list.token !== token || list.root !== library.rootPath) {
        throw new Error('Nothing was deleted. This list is out of date. Look again, then try once more.')
      }
      // Whatever comes of it, the list has had its use.
      listed.delete(library.id)

      const root = fs.realpathSync.native(library.rootPath)
      // Whether a folder is still where it was, and not a link that leads out of the library.
      const inside = new Map()
      const isInside = dir => {
        if (!inside.has(dir)) {
          let real = null
          try { real = fs.realpathSync.native(dir) } catch { /* gone */ }
          inside.set(dir, real !== null && (real === root || isInsideRoot(real, root)))
        }
        return inside.get(dir)
      }

      const result = { deleted: 0, bytes: 0, gone: 0, failed: [], stopped: false }
      job.total = list.files.length
      for (const { rel } of list.files) {
        if (job.stopping) { result.stopped = true; break }
        job.current++
        const file = path.join(library.rootPath, rel)
        const size = isInside(path.dirname(file)) ? await junkSize(file) : null
        if (size === null) result.gone++
        else {
          try {
            disk.removeFile(file)
            result.deleted++
            result.bytes += size
          } catch (err) {
            // Gone since it was looked at: macOS removes a `._` file with the one it is for.
            if (err.code === 'ENOENT') result.gone++
            else result.failed.push({ file: rel, reason: err.code ?? err.message })
          }
        }
        if (job.current % 25 === 0) {
          say(library.id, 'deleting', job.current, job.total)
          await new Promise(resolve => setImmediate(resolve))
        }
      }
      return result
    })
  }

  return { findClutter, stopFindingClutter, deleteClutter }
}

module.exports = { clutterOperations }
