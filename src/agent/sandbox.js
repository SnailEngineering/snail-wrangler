const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { open } = require('../main/db')
const { confine, isPlainFile } = require('../main/disk-writes')
const { relativeWithin } = require('../main/paths')
const secrets = require('../main/secrets')
const session = require('../main/session')

// A throwaway profile and libraries, in a folder of their own under the temp
// folder. It is the only place anything may be moved without a window and
// somebody at it, so every question here is answered "no" unless it is plainly
// "yes".
//
//   sw-headless-XXXXXX/
//     .snail-wrangler-sandbox    says what this is, and which one
//     profile/                   the database
//     libraries/                 every library, and nothing else
//
// What this does not defend against is another program run by the same user. It
// can swap a folder for a link between the check and the call that follows it,
// which is as short a time as this can make it and not none; and it could move
// the files itself. Nor can this see a folder on the same disk mounted inside
// the sandbox a second time (a bind mount), which takes an administrator.
// Reading is not confined, only writing is: where a scan starts is checked, and
// what is swapped for a link while it runs is not.

const PREFIX = 'sw-headless-'
const MARKER = '.snail-wrangler-sandbox'
const DATABASE = 'snail-wrangler.db'
// The database, and what SQLite writes beside it.
const DATABASE_FILES = ['', '-wal', '-shm', '-journal'].map(suffix => DATABASE + suffix)

const markerFor = dir => `snail-wrangler sandbox ${path.basename(dir)}\n`

function refuse(why) {
  throw new Error(`That cannot be used as a sandbox: ${why}.`)
}

// Where libraries are really kept: mounted volumes, under either name macOS has
// for them, and network paths. Judged by the spelling alone, so that asking does
// not touch the share.
function isShared(p) {
  if (/^[\\/]{2}/.test(p)) return true
  return [p, path.resolve(p)]
    .map(s => s.replace(/^[A-Za-z]:/, '').replace(/[\\/]+/g, '/'))
    .some(s => /^(\/system\/volumes\/data)?\/volumes(\/|$)/i.test(s))
}

// The operating system's own answer, which also gives each name the case the
// disk has it in.
const realpath = p => fs.realpathSync.native(p)
const hasDots = p => p.split(/[\\/]/).includes('..')

// Taken apart as text, `link/..` is the folder the link is in. The disk goes
// through the link first and answers the folder above wherever that led.
const isPlainlyNamed = p =>
  typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0') && !hasDots(p) && !isShared(p)

const isRealFolder = p => !!fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory()

// Where sandboxes are made, and the only place one is looked for.
function tempFolder() {
  const named = os.tmpdir()
  if (!isPlainlyNamed(named)) refuse('the temp folder is on a mounted volume, or is not a full path')
  const real = realpath(named)
  if (isShared(real)) refuse('the temp folder is on a mounted volume')
  return real
}

function make(temp) {
  const dir = fs.mkdtempSync(path.join(temp, PREFIX))
  const made = fs.lstatSync(dir, { bigint: true })
  try {
    fs.mkdirSync(path.join(dir, 'profile'), { mode: 0o700 })
    fs.mkdirSync(path.join(dir, 'libraries'), { mode: 0o700 })
    fs.writeFileSync(path.join(dir, MARKER), markerFor(dir), { flag: 'wx', mode: 0o600 })
  } catch (err) {
    remove(dir, made)
    throw err
  }
  return { dir, made }
}

// A sandbox an earlier run made and left. Answers its real path.
function recognise(given, temp) {
  if (typeof given !== 'string' || !given) refuse('no folder was named')
  if (isShared(given)) refuse('it is on a mounted volume')
  if (!isPlainlyNamed(given)) refuse('it is not a full path')
  // Without a slash at the end, which would have a link followed.
  const named = path.resolve(given)
  if (!isRealFolder(named)) refuse('it is a link, or not a folder')
  const dir = realpath(named)
  if (isShared(dir)) refuse('it is on a mounted volume')
  if (path.dirname(dir) !== temp || !path.basename(dir).startsWith(PREFIX)) refuse('it is not one this app made in the temp folder')

  // Windows has neither owners nor modes to ask about.
  if (process.getuid) {
    const { uid, mode } = fs.lstatSync(dir)
    if (uid !== process.getuid()) refuse('it belongs to another user')
    if (mode & 0o022) refuse('other users can write to it')
  }

  const marker = path.join(dir, MARKER)
  const marked = fs.existsSync(marker) && isPlainFile(marker) && fs.readFileSync(marker, 'utf8') === markerFor(dir)
  if (!marked) refuse('it is not marked as one')
  const [profile, libraries] = ['profile', 'libraries'].map(name => path.join(dir, name))
  if (!isRealFolder(profile) || !isRealFolder(libraries)) refuse('its folders are missing, or are links')
  // A link here would have the database it leads to opened, and written to.
  if (!DATABASE_FILES.every(name => isPlainFile(path.join(profile, name)))) refuse('its database is a link')
  return dir
}

// Whether a path is inside `libraries`, wherever its links lead. What does not
// exist yet is where the closest folder above it is.
function isWithin(libraries, dev, p) {
  if (!isPlainlyNamed(p)) return false
  try {
    let existing = path.resolve(p)
    const missing = []
    // `lstat`, so that a link to nothing counts as being there. Its target cannot
    // be resolved, which below is a "no".
    while (!fs.lstatSync(existing, { throwIfNoEntry: false })) {
      if (path.dirname(existing) === existing) return false
      missing.unshift(path.basename(existing))
      existing = path.dirname(existing)
    }
    const real = realpath(existing)
    // Another disk mounted inside the sandbox is somebody's, wherever it hangs.
    if (fs.lstatSync(real, { bigint: true }).dev !== dev) return false
    return relativeWithin(libraries, path.join(real, ...missing)) != null
  } catch {
    return false
  }
}

function assertOneDisk(dir, dev) {
  if (fs.lstatSync(dir, { bigint: true }).dev !== dev) throw new Error(`another disk is mounted at ${dir}`)
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) assertOneDisk(path.join(dir, entry.name), dev)
  }
}

// Deletes the folder this process made, and only while it is still that folder
// and not one put in its place. `rm` removes a link and leaves what it leads to,
// but would go on into a mounted disk, so nothing is removed if there is one.
function remove(dir, made) {
  const now = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false })
  if (!now) return
  if (!now.isDirectory() || now.dev !== made.dev || now.ino !== made.ino || realpath(dir) !== dir) {
    throw new Error(`The sandbox was not deleted: ${dir} is not the folder that was made.`)
  }
  try {
    assertOneDisk(dir, made.dev)
  } catch (err) {
    throw new Error(`The sandbox was not deleted: ${err.message}.`)
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}

// Deletes the folder whatever becomes of the database, which somebody else may
// have closed already.
function letGo(db, dir, made) {
  try {
    db?.close()
  } catch (err) {
    // What it says when it is not open.
    if (err.code !== 'ERR_INVALID_STATE') throw err
  } finally {
    if (made) remove(dir, made)
  }
}

// Seals with a key that is only ever in memory, so that a credential is not left
// readable in a temp folder. One for the process: `secrets` has room for one.
const key = crypto.randomBytes(32)
const memoryBackend = {
  isEncryptionAvailable: () => true,
  encryptString(text) {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    const sealed = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), sealed])
  },
  decryptString(sealed) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12))
    decipher.setAuthTag(sealed.subarray(12, 28))
    return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8')
  },
}

// The sandboxes open now, which is what makes one real. Nothing about the object
// itself is believed: a copy of one has everything but its place in here.
const sandboxes = new WeakSet()
const isSandbox = value => sandboxes.has(value)

// Where moves, undo and moves.log may write, in this whole process. From the
// first sandbox on that is the open ones and nothing else, and once the last is
// closed it is nowhere at all. Not every write there is: the database has its
// own place, and an exported plan goes wherever the host's `saveFile` says,
// which is why the host of a process with no window must not have one.
const writable = new Set()
let confined = false
function confineProcess() {
  if (confined) return
  confine(p => [...writable].some(holds => holds(p)))
  confined = true
}

// With no `dir`, a new sandbox, deleted when it is closed unless `keep` says not
// to. With one, a sandbox made before, which is always kept.
function openSandbox(options = {}) {
  const temp = tempFolder()
  const { dir, made } = options.dir === undefined ? make(temp) : { dir: recognise(options.dir, temp), made: null }
  const libraries = path.join(dir, 'libraries')
  const { dev } = fs.lstatSync(dir, { bigint: true })
  const holds = p => isWithin(libraries, dev, p)

  let db = null
  try {
    confineProcess()
    secrets.useBackend(memoryBackend)
    db = open(path.join(dir, 'profile', DATABASE))
    const tmdbKey = process.env.TMDB_API_KEY?.trim()
    if (tmdbKey) session.saveSharedCredential(db, 'tmdb', tmdbKey)
  } catch (err) {
    letGo(db, dir, made)
    throw err
  }

  const sandbox = Object.freeze({
    dir, libraries, db, holds,
    // Whatever is still running finds that it may write nothing.
    close() {
      if (!sandboxes.delete(sandbox)) return
      writable.delete(holds)
      letGo(db, dir, options.keep ? null : made)
    },
  })
  sandboxes.add(sandbox)
  writable.add(holds)
  return sandbox
}

module.exports = { openSandbox, isSandbox }
