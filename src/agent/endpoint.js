// Where an agent's launcher finds the app: a file only this user can read, naming a
// socket and the token to send down it.
//
// On macOS and Linux the socket is in a folder nobody else can look into, and that is
// what keeps others out: Node makes a socket anybody may connect to, and it is only
// changed afterwards. On Windows there are no modes. A pipe made as Node makes it lets
// its owner, administrators and the system write to it, and anybody read, and possibly
// from another computer. Its name is no secret either, since pipes can be listed. Who
// can only read can send no token, and is told nothing.
const crypto = require('crypto')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { writeFileAtomic } = require('../main/atomic')

const VERSION = 1
// Of a path, in bytes. macOS has room for 103 and Linux for 107.
const MAX_SOCKET_PATH = 100
const TEMP_PREFIX = 'snail-wrangler-'
// The names `chooseSocket` gives.
const TEMP_FOLDER = /^snail-wrangler-\w{6}$/
const SOCKET = /^[0-9a-f]{8}$/
const HALF_WRITTEN = /^\.agent-access\.json\.(\d+)\.tmp$/
const MAX_FILE = 4096
const PROBE_MS = 1000

const WINDOWS = process.platform === 'win32'

const endpointFile = dir => path.join(dir, 'agent-access.json')
const socketFolder = dir => path.join(dir, 'agent')
const isMine = stat => WINDOWS || stat.uid === process.getuid()

// A new address each time. Closing a socket removes whatever has its name by then, so
// with one name for all, two copies of the app could remove each other's.
function chooseSocket(dir) {
  if (WINDOWS) return `\\\\.\\pipe\\snail-wrangler-${crypto.randomBytes(16).toString('hex')}`
  const name = crypto.randomBytes(4).toString('hex')
  const socket = path.join(socketFolder(dir), name)
  if (Buffer.byteLength(socket) <= MAX_SOCKET_PATH) {
    makePrivate(dir)
    return socket
  }
  if (Buffer.byteLength(path.join(os.tmpdir(), `${TEMP_PREFIX}XXXXXX`, name)) > MAX_SOCKET_PATH) {
    throw new Error('The app\'s own folder and the temp folder both have paths too long for a socket.')
  }
  // Which only this user can look into, from the start.
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX)), name)
}

// The folder for the socket, there and closed to everybody else.
function makePrivate(dir) {
  const folder = socketFolder(dir)
  try {
    fs.mkdirSync(folder, { mode: 0o700 })
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
  }
  const found = fs.lstatSync(folder)
  if (!found.isDirectory()) throw new Error(`${folder} is not a folder, so it was left alone.`)
  if (!isMine(found)) throw new Error(`${folder} belongs to another user.`)
  if (found.mode & 0o077) fs.chmodSync(folder, 0o700)
}

// Whoever can write to the folder these are in can put others in their place.
function checkFolder(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (WINDOWS) return
  const { uid, mode } = fs.statSync(dir)
  if (!isMine({ uid })) throw new Error(`${dir} belongs to another user.`)
  if (mode & 0o002) throw new Error(`Everybody on this computer can write to ${dir}, so agents cannot be let in safely.`)
}

function writeEndpoint(dir, { socket, token }) {
  writeFileAtomic(endpointFile(dir), `${JSON.stringify({ version: VERSION, socket, token, pid: process.pid })}\n`, { mode: 0o600 })
}

// What the file says, or null if there is none that this app would have written.
function readEndpoint(dir) {
  let fd
  try {
    // Not through a link, and not waiting for ever on a pipe somebody left there.
    // Windows has neither flag.
    fd = fs.openSync(endpointFile(dir), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || !isMine(stat) || stat.size > MAX_FILE) return null
    const { version, socket, token, pid } = JSON.parse(fs.readFileSync(fd, 'utf8'))
    return version === VERSION && typeof socket === 'string' && typeof token === 'string' && Number.isInteger(pid) && pid > 0
      ? { socket, token, pid } : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

// Only while it is still the one with this token in it.
function removeEndpoint(dir, token) {
  if (readEndpoint(dir)?.token === token) fs.rmSync(endpointFile(dir), { force: true })
}

// Nothing but a socket is ever removed, and no folder but one made here for it. The
// address may be out of a file that somebody else has had a hand in, so it has to be
// one this app would have chosen. With another temp folder than last time, what is in
// the last one stays.
function removeSocket(dir, socket) {
  if (WINDOWS) return
  const folder = path.dirname(socket)
  const isTemp = path.dirname(folder) === os.tmpdir() && TEMP_FOLDER.test(path.basename(folder))
  if (!SOCKET.test(path.basename(socket)) || (folder !== socketFolder(dir) && !isTemp)) return
  try {
    const within = fs.lstatSync(folder)
    if (!within.isDirectory() || !isMine(within)) return
  } catch {
    return
  }
  try {
    const stat = fs.lstatSync(socket)
    if (stat.isSocket() && isMine(stat)) fs.unlinkSync(socket)
  } catch { /* it is gone */ }
  if (!isTemp) return
  try { fs.rmdirSync(folder) } catch { /* gone, or there is something else in it */ }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// One that is too busy to say so is there.
function answers(socket) {
  return new Promise(resolve => {
    const probe = net.connect(socket)
    const done = is => { clearTimeout(timer); probe.destroy(); resolve(is) }
    const timer = setTimeout(done, PROBE_MS, true)
    probe.on('connect', () => done(true))
    probe.on('error', () => done(false))
  })
}

// Clears away what a run that crashed left, and refuses if there is one still going.
// The process is asked after too: once it has gone, its pipe's name is anybody's.
async function clearOld(dir) {
  for (const name of fs.readdirSync(dir)) {
    const [, pid] = HALF_WRITTEN.exec(name) ?? []
    if (pid && !isRunning(Number(pid))) fs.rmSync(path.join(dir, name), { force: true, recursive: true })
  }
  const old = readEndpoint(dir)
  if (!old) return
  if (isRunning(old.pid) && await answers(old.socket)) throw new Error('Another copy of Snail Wrangler is letting agents in already.')
  removeSocket(dir, old.socket)
  removeEndpoint(dir, old.token)
}

module.exports = { endpointFile, checkFolder, chooseSocket, writeEndpoint, readEndpoint, removeEndpoint, removeSocket, clearOld }
