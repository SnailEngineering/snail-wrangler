// The door agents come in by: a socket, and a token to be let through it.
//
// Whoever connects has a few seconds to send one line, `{"token":"…"}`, and is told
// nothing until it has. What follows the line is MCP, and is handed on.
const crypto = require('crypto')
const fs = require('fs')
const net = require('net')
const path = require('path')
const { checkFolder, chooseSocket, writeEndpoint, removeEndpoint, removeSocket, clearOld } = require('./endpoint')

const MAX_AGENTS = 8
// Those who have not sent the token yet are counted apart, so that they cannot take
// an agent's place.
const MAX_WAITING = 32
const MAX_LINE = 1024
// How long whoever has just come is left alone, however many there are. A token is on its
// way by then, and when many come at once those may all be ahead of it. That there are more
// than a few hundred is no reason to wait.
const GRACE_MS = 100
const MOST_WAITING = 256
const TOKEN_MS = 5000
// How long somebody who is leaving has to read what was already written. The launcher
// takes it all at once then, however slow its agent is.
const LAST_WORDS_MS = 2000

const NEWLINE = 0x0a

// Hashed first: the comparison needs two of one length, and so gives none away.
const digest = text => crypto.createHash('sha256').update(text).digest()

function isToken(line, expected) {
  try {
    const { token } = JSON.parse(line.toString('utf8'))
    return typeof token === 'string' && crypto.timingSafeEqual(digest(token), expected)
  } catch {
    return false
  }
}

// `dir` is the app's own folder. `onConnection` gets `{ input, output, onClose }` for
// each agent let in, which is what an agent server's `connect` takes, and has to
// start reading `input` before it returns.
function createListener({ dir, onConnection, tokenMs = TOKEN_MS }) {
  const home = path.resolve(dir)
  // One run from a start to its stop, so that one still on its way up when it is
  // stopped cannot touch the next.
  let current = null
  let stopping = Promise.resolve()

  // Answers true once agents can connect, and false if it was stopped first.
  function start() {
    if (current) return current.started
    const run = { stopped: false, server: null, socket: null, token: null, waiting: new Set(), agents: new Set(), thinning: false }
    current = run
    run.started = open(run).catch(err => {
      if (run.stopped) return false
      current = null
      close(run)
      throw err
    })
    return run.started
  }

  async function open(run) {
    checkFolder(home)
    await clearOld(home)
    if (run.stopped) return false
    run.token = crypto.randomBytes(32).toString('hex')
    run.socket = chooseSocket(home)
    run.server = net.createServer(socket => arrive(run, socket))
    await new Promise((resolve, reject) => {
      run.server.once('listening', resolve)
      run.server.once('close', resolve)
      run.server.on('error', reject)
      run.server.listen(run.socket)
    })
    if (run.stopped) return false
    // One that could not be accepted, for want of file handles say, is not the app's
    // end: without this it would be.
    run.server.on('error', err => console.error('[agent]', err.message))
    if (process.platform !== 'win32') fs.chmodSync(run.socket, 0o600)
    writeEndpoint(home, run)
    return true
  }

  function arrive(run, socket) {
    // Whatever goes wrong with it, it closes, and that is all there is to do.
    socket.on('error', () => {})
    if (run.stopped) return socket.destroy()
    const { waiting, agents } = run
    if (waiting.size >= MOST_WAITING) makeRoom(waiting, MOST_WAITING - 1)
    waiting.add(socket)
    // After what has arrived by then has been read, which is what the second wait is for.
    if (waiting.size > MAX_WAITING && !run.thinning) {
      run.thinning = true
      setTimeout(() => setImmediate(() => {
        run.thinning = false
        makeRoom(waiting, MAX_WAITING)
      }), GRACE_MS).unref()
    }
    const deadline = setTimeout(() => socket.destroy(), tokenMs)
    let sent = Buffer.alloc(0)

    function read(chunk) {
      sent = Buffer.concat([sent, chunk])
      const end = sent.indexOf(NEWLINE)
      if (end < 0 ? sent.length >= MAX_LINE : end >= MAX_LINE) return socket.destroy()
      if (end < 0) return
      if (agents.size >= MAX_AGENTS || !isToken(sent.subarray(0, end), digest(run.token))) return socket.destroy()
      clearTimeout(deadline)
      waiting.delete(socket)
      agents.add(socket)
      socket.off('data', read)
      socket.pause()
      if (sent.length > end + 1) socket.unshift(sent.subarray(end + 1))
      letIn(socket)
    }

    socket.on('data', read)
    socket.on('close', () => {
      clearTimeout(deadline)
      waiting.delete(socket)
      agents.delete(socket)
    })
  }

  // Those who have said nothing for longest go. A launcher sends its token at once, and is
  // never one of them for long.
  function makeRoom(waiting, most) {
    for (const socket of waiting) {
      if (waiting.size <= most) return
      waiting.delete(socket)
      socket.destroy()
    }
  }

  function letIn(socket) {
    function onClose() {
      socket.end()
      const late = setTimeout(() => socket.destroy(), LAST_WORDS_MS)
      socket.once('close', () => clearTimeout(late))
    }
    try {
      onConnection({ input: socket, output: socket, onClose })
    } catch (err) {
      console.error('[agent]', err.message)
      return socket.destroy()
    }
    // Nothing more is read from an agent that is not reading its answers, or they
    // would pile up here.
    socket.on('data', () => { if (socket.writableNeedDrain) socket.pause() })
    socket.on('drain', () => socket.resume())
    // Paused above, it stays so whoever listens to it.
    socket.resume()
  }

  // Everything is shut and removed by the time this returns, since an app that is
  // quitting waits for nothing. What it answers settles once the socket has closed.
  function stop() {
    if (!current) return stopping
    const run = current
    current = null
    stopping = close(run)
    return stopping
  }

  // Each of these is done whatever became of the one before, and none of it throws: an
  // app that is quitting has more to close than this.
  function close(run) {
    run.stopped = true
    const attempt = step => {
      try {
        step()
      } catch (err) {
        console.error('[agent]', err.message)
      }
    }
    const closed = new Promise(resolve => {
      if (run.server) attempt(() => run.server.close(() => resolve()))
      else resolve()
    })
    for (const socket of [...run.waiting, ...run.agents]) attempt(() => socket.destroy())
    if (run.token) attempt(() => removeEndpoint(home, run.token))
    if (run.socket) attempt(() => removeSocket(home, run.socket))
    return closed
  }

  return { start, stop, connected: () => current?.agents.size ?? 0 }
}

module.exports = { createListener }
