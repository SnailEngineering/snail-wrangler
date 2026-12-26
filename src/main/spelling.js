const fs = require('fs')
const path = require('path')
const { relativeWithin } = require('./paths')

// One place written in two ways. A Mac's disk ignores case, and how an accent is
// encoded, and keeps whichever way a folder was first written.

// True when two paths name the same thing on disk. On a case-insensitive
// volume "brandon sanderson" and "Brandon Sanderson" both exist and are one
// directory, so a rename that only changes case would otherwise be rejected as
// a collision with itself — and fixing capitalisation is exactly the kind of
// tidying this tool is for.
//
// It is the only thing standing between a rename and something it would
// overwrite — POSIX rename(2) replaces a file without a word — so it says
// "same" only when it has to. The two paths must differ by nothing but case
// (or Unicode normalisation, which macOS volumes also ignore): two hard links
// share an inode and are still two names, and moving one onto the other
// destroys a name. And an inode of 0 is no inode at all — some network
// filesystems report it for everything — so it proves nothing.
const fold = p => path.resolve(p).normalize('NFC').toLowerCase()

// `stat` is for a caller that has looked at both already.
function sameEntry(a, b, stat = fs.lstatSync) {
  if (fold(a) !== fold(b)) return false
  try {
    const x = stat(a)
    const y = stat(b)
    if (!x.ino || !y.ino) return false
    return x.ino === y.ino && x.dev === y.dev
  } catch {
    return false
  }
}

// Refuses a rename that would write over something. Asked right before each one: a file
// can come from another computer at any time, and rename(2) replaces it without a word.
function assertVacant(from, to) {
  if (fs.lstatSync(to, { throwIfNoEntry: false }) && !sameEntry(from, to)) {
    throw new Error(`there is a ${path.basename(to)} where it would go`)
  }
}

// A path in a library as the disk spells it, which is how a scan will find it: a folder
// that was there already keeps its own spelling, whatever was moved into it. One that
// is not there, or is reached through a link, is as it was given.
function asOnDisk(root, relPath) {
  try {
    const real = fs.realpathSync.native
    const found = relativeWithin(real(root), real(path.join(root, relPath)))
    return found && fold(found) === fold(relPath) ? found : relPath
  } catch {
    return relPath
  }
}

// Whether the disk a folder is on takes two names that differ by case for one, found out
// by asking for something that is there under the other spelling. A folder with no letter
// in it is asked about by the one it is in, up to `root`. Null where nothing says.
function ignoresCase(dir, root = dir) {
  let names = []
  try { names = fs.readdirSync(dir) } catch { /* the one above may say */ }
  const here = new Set(names)
  for (const name of names) {
    const other = name.replace(/[a-z]/gi, c => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
    if (other === name) continue
    if (here.has(other)) return false
    try {
      fs.lstatSync(path.join(dir, other))
      return true
    } catch (err) {
      if (err.code === 'ENOENT') return false
    }
  }
  return relativeWithin(root, dir) ? ignoresCase(path.dirname(dir), root) : null
}

module.exports = { fold, sameEntry, assertVacant, asOnDisk, ignoresCase }
