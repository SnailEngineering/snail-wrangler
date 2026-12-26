#!/usr/bin/env node
// What an agent starts to talk to the app: it copies bytes between the agent, on
// stdin and stdout, and the app's socket.
//
//   node src/agent/launcher.js --endpoint <file>
//
// The file is the one the app writes while agents are let in. What goes wrong is said
// on stderr. Stdout has only whole lines from the app on it.
//
// It is run by whatever `node` is there, which may be an old one, and has to get as
// far as saying so. So it loads nothing but what Node has built in, and nothing newer
// than Node 6 can parse is written here: no `?.`, `??`, `catch {` or object spread.
'use strict'

const fs = require('fs')
const net = require('net')

const OLDEST_NODE = 18
const CONNECT_MS = 5000
// Once the agent has nothing more to ask: how long nothing may move, of what the app
// still says or the agent still reads.
const LAST_WORDS_MS = 2000
const SLOW_MS = 10000
// How often an agent that is told nothing is looked for.
const LOOK_MS = 5000
// To the agent in pieces, so that it shows when a slow one is still reading.
const PIECE = 4096
// From an agent, before it has to wait for the app. Until then it is read from, which
// is the only way to hear that it has gone.
const MAX_AHEAD = 4 * 1024 * 1024
const MAX_FILE = 4096
const NEWLINE = 0x0a
const WINDOWS = process.platform === 'win32'

const OPEN_IT = 'Open the app, turn on agent access, then connect again.'
const NOT_RUNNING = `Snail Wrangler is not running. What it left behind is from an earlier run. ${OPEN_IT}`

const isMine = stat => process.platform === 'win32' || stat.uid === process.getuid()

// Nobody may be reading any more, at either.
process.stderr.on('error', () => {})

// With something still being written to an agent that does not read, Windows does not let a
// process go either: it waits for that write. Ended from outside it goes, with 1.
function quit(code) {
  if (WINDOWS && code === 1) process.kill(process.pid, 'SIGKILL')
  process.exit(code)
}

function fail(message, code) {
  // On Windows a pipe is written to in its own time, and exiting would cut it off.
  process.stderr.write(`${message}\n`, () => quit(code || 1))
}

// Throws in words for a person.
function readEndpoint(file) {
  let fd
  try {
    // Not through a link, and not waiting for ever on a pipe somebody left there.
    // Windows has neither flag.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`Snail Wrangler is not running, or agent access is turned off in it. ${OPEN_IT}`)
    throw new Error(`The file given with --endpoint could not be read (${err.code}).`)
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error('What was given with --endpoint is not a file.')
    if (!isMine(stat)) throw new Error('The file given with --endpoint belongs to another user, so it was not used.')
    if (process.platform !== 'win32' && stat.mode & 0o077) throw new Error('Other users can get at the file given with --endpoint, so it was not used.')
    const found = stat.size > MAX_FILE ? null : parse(fs.readFileSync(fd, 'utf8'))
    if (!found) throw new Error('The file given with --endpoint is not one this version of Snail Wrangler wrote.')
    return found
  } finally {
    fs.closeSync(fd)
  }
}

function parse(text) {
  try {
    const found = JSON.parse(text)
    return found.version === 1 && typeof found.socket === 'string' && typeof found.token === 'string' && found.pid > 0 ? found : null
  } catch (err) {
    return null
  }
}

// Whether what the file names can still be the app's. Once the app has gone, somebody
// else may have taken the name, and would have the agent's ear.
function isThere(endpoint) {
  try {
    process.kill(endpoint.pid, 0)
    if (process.platform === 'win32') return true
    const stat = fs.lstatSync(endpoint.socket)
    return stat.isSocket() && isMine(stat)
  } catch (err) {
    return false
  }
}

// To the agent, and `done` once it has it. On Windows Node writes to a pipe there and then,
// and all of the process waits for whoever reads it: with an agent that has stopped, none
// of the times here would ever come. A write to a file waits on a thread of its own.
function tell(piece, done) {
  if (!WINDOWS) return process.stdout.write(piece, done)
  return fs.write(1, piece, 0, piece.length, null, (err, written) => {
    // The agent has gone.
    if (err) return process.exit()
    return written < piece.length ? tell(piece.slice(written), done) : done()
  })
}

function talk(endpoint) {
  const stdin = process.stdin
  const agent = WINDOWS ? null : process.stdout
  const app = net.connect(endpoint.socket)
  const late = setTimeout(() => fail('Snail Wrangler is not answering.'), CONNECT_MS)
  let connected = false
  let closed = false
  let trouble = null
  let slow = null
  let answered = false
  // The start of a line whose end has not come, and whole ones on their way out.
  let held = []
  let lines = []
  let writing = false
  // Set once the agent has nothing more to ask.
  let leaving = null

  function leave() {
    if (leaving) return
    app.end()
    // All of it now, so that the app need not wait for a slow agent.
    app.resume()
    moved(true)
  }

  function moved(first) {
    if (!leaving && !first) return
    clearTimeout(leaving)
    leaving = setTimeout(() => {
      if (writing || held.length > 0) return fail('The agent did not read all of what Snail Wrangler answered, and the rest was left out.')
      return process.exit(app.writableLength > 0 ? 1 : 0)
    }, LAST_WORDS_MS)
  }

  function write() {
    if (writing) return
    if (lines.length === 0) {
      if (closed) finish()
      else app.resume()
      return
    }
    writing = true
    const piece = lines[0].slice(0, PIECE)
    if (piece.length < lines[0].length) lines[0] = lines[0].slice(PIECE)
    else lines.shift()
    tell(piece, () => {
      writing = false
      moved()
      write()
    })
  }

  // The app has gone, and everything whole that it said has been passed on.
  function finish() {
    const cut = held.length > 0 ? ' Its last answer was cut short, and was left out.' : ''
    if (leaving && !cut) return process.exit()
    if (!answered) return fail('Snail Wrangler closed the connection without answering. It may have been restarted or closed just now, or have as many agents connected as it allows.')
    return fail(`Snail Wrangler has gone away, or agent access was turned off.${cut}`)
  }

  app.on('connect', () => {
    clearTimeout(late)
    connected = true
    app.write(`${JSON.stringify({ token: endpoint.token })}\n`)
    stdin.on('data', chunk => {
      if (!slow) {
        slow = setTimeout(() => {
          if (!answered) process.stderr.write('Snail Wrangler has not answered yet. Still waiting for it.\n')
        }, SLOW_MS)
      }
      app.write(chunk)
      if (app.writableLength > MAX_AHEAD) stdin.pause()
    })
    app.on('drain', () => stdin.resume())
    stdin.on('end', leave)
    stdin.on('close', leave)
    stdin.on('error', leave)
    // Nothing is written, and it still fails if there is nobody at the other end.
    if (agent) setInterval(() => { if (!writing) agent.write('') }, LOOK_MS)
  })

  app.on('data', chunk => {
    answered = true
    moved()
    const end = chunk.lastIndexOf(NEWLINE) + 1
    if (end > 0) {
      lines.push(Buffer.concat(held.concat(chunk.slice(0, end))))
      held = []
    }
    if (end < chunk.length) held.push(chunk.slice(end))
    // Not read from again until all this has been passed on.
    if (end > 0 && !leaving) app.pause()
    write()
  })

  // The agent has gone.
  if (agent) agent.on('error', () => process.exit())

  app.on('error', err => { trouble = err })
  app.on('close', () => {
    clearTimeout(late)
    closed = true
    if (connected) return write()
    const gone = trouble && (trouble.code === 'ENOENT' || trouble.code === 'ECONNREFUSED')
    return fail(gone ? NOT_RUNNING : `Snail Wrangler could not be reached (${trouble ? trouble.code : 'closed'}).`)
  })
}

function main() {
  if (parseInt(process.versions.node, 10) < OLDEST_NODE) {
    return fail(`Snail Wrangler's launcher needs Node ${OLDEST_NODE} or newer, and this is ${process.versions.node}.`)
  }
  const args = process.argv.slice(2)
  if (args.length !== 2 || args[0] !== '--endpoint' || !args[1]) return fail('Usage: node launcher.js --endpoint <file>', 2)
  let endpoint
  try {
    endpoint = readEndpoint(args[1])
  } catch (err) {
    return fail(err.message)
  }
  if (!isThere(endpoint)) return fail(NOT_RUNNING)
  return talk(endpoint)
}

main()
