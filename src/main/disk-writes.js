const fs = require('fs')
const path = require('path')

// Every change a move, an undo or moves.log makes to a disk goes through here.
//
// In the app these are the plain `fs` calls and nothing more. A process that
// works in a sandbox confines them first, and from then on each path is asked
// about immediately before the call that would use it: a batch gives way between
// one move and the next, and what was checked when it began may not hold by its
// end. It also covers what nobody asked to have moved: the log, a folder made
// for a destination, one tidied away afterwards.

let allows = null

// Once, and for the life of the process. There is no way to lift it.
function confine(test) {
  if (typeof test !== 'function') throw new Error('confine needs a test for a path')
  if (allows) throw new Error('writes are already confined')
  allows = test
}

function check(...paths) {
  if (!allows) return
  for (const p of paths) {
    if (allows(p) !== true) throw new Error(`refused, because it is outside the sandbox: ${p}`)
  }
}

// Whether a file can be written without the change landing somewhere else: it is
// not there yet, or is an ordinary file with this one name. A link leads to
// another file, and a hard link is another file under a second name.
function isPlainFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  return !stat || (stat.isFile() && stat.nlink === 1)
}

const NOT_PLAIN = 'refused, because it is a link or not an ordinary file'

function rename(from, to) {
  check(from, to)
  fs.renameSync(from, to)
}

function makeFolder(dir) {
  check(dir)
  fs.mkdirSync(dir, { recursive: true })
}

function removeFile(file) {
  check(file)
  fs.unlinkSync(file)
}

function removeEmptyFolder(dir) {
  check(dir)
  fs.rmdirSync(dir)
}

function append(file, text) {
  if (!allows) return fs.appendFileSync(file, text)
  check(file)
  if (!isPlainFile(file)) throw new Error(`${NOT_PLAIN}: ${path.basename(file)}`)
  // Asked of the file once it is open as well, where there can be no doubt
  // which one it is. Windows has neither flag.
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants
  const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${NOT_PLAIN}: ${path.basename(file)}`)
    fs.writeFileSync(fd, text)
  } finally {
    fs.closeSync(fd)
  }
}

module.exports = { confine, isPlainFile, rename, makeFolder, removeFile, removeEmptyFolder, append }
