const fs = require('node:fs')

// A disk on which two spellings are two names, as a NAS as a rule is, on top of one where
// they may be one. Every path below a `scanned` library is kept there under a name with
// its capitals and its combining accents written out, and read back as it was given.
//
// Only calls through `fs` see it, which is all that the app makes of a library.
const ROOT_RE = /^(.*[\\/]sw-same-[^\\/]+)([\\/].*)$/s
const encode = s => s.replace(/[A-Z]/g, c => `^${c.toLowerCase()}`).replace(/\p{M}/gu, c => `~${c.codePointAt(0).toString(16).padStart(4, '0')}`)
const decode = s => s.replace(/~([0-9a-f]{4})/g, (_, code) => String.fromCodePoint(parseInt(code, 16))).replace(/\^(.)/g, (_, c) => c.toUpperCase())
const inside = turn => p => {
  const found = typeof p === 'string' && ROOT_RE.exec(p)
  return found ? found[1] + turn(found[2]) : p
}
const [toDisk, fromDisk] = [inside(encode), inside(decode)]

const ONE = ['lstatSync', 'statSync', 'existsSync', 'mkdirSync', 'openSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'accessSync', 'rmdirSync', 'rmSync', 'unlinkSync', 'utimesSync', 'truncateSync']
const ONE_LATER = ['lstat', 'stat', 'access', 'readFile', 'open', 'mkdir']

function useExactDisk(t) {
  const put = (on, name, fn) => { const real = on[name]; on[name] = Object.assign(fn(real.bind(on)), { native: real.native }); t.after(() => { on[name] = real }) }
  // What `fs` calls of itself has the name as the disk has it already.
  let within = false
  const once = (p, call) => {
    if (within) return call(p)
    within = true
    try { return call(toDisk(p)) } finally { within = false }
  }
  for (const name of ONE) put(fs, name, real => (p, ...rest) => once(p, on => real(on, ...rest)))
  for (const name of ONE_LATER) put(fs.promises, name, real => (p, ...rest) => real(toDisk(p), ...rest))
  put(fs, 'renameSync', real => (a, b) => real(toDisk(a), toDisk(b)))
  const listed = (dir, entries) => entries.map(e => {
    if (typeof e === 'string') return decode(e)
    return Object.assign(Object.create(Object.getPrototypeOf(e)), e, { name: decode(e.name), parentPath: dir })
  })
  put(fs, 'readdirSync', real => (dir, ...rest) => (within ? real(dir, ...rest) : listed(dir, once(dir, on => real(on, ...rest)))))
  put(fs.promises, 'readdir', real => async (dir, ...rest) => listed(dir, await real(toDisk(dir), ...rest)))
  const { native } = fs.realpathSync
  put(fs, 'realpathSync', real => p => fromDisk(real(toDisk(p))))
  fs.realpathSync.native = p => fromDisk(native(toDisk(p)))
  t.after(() => { fs.realpathSync.native = native })
}

module.exports = { useExactDisk }
