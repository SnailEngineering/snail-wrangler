#!/usr/bin/env node
// An MCP server with no window, on a throwaway profile, over stdin and stdout.
//
//   node src/agent/headless.js [--dir <sandbox>] [--offline] [--keep]
//
//   --dir      a sandbox an earlier run kept, instead of a new one
//   --offline  ask no provider anything
//   --keep     leave a new sandbox there afterwards
//
// `TMDB_API_KEY` in the environment is the key for films and television.
//
// Stdout belongs to the protocol from the first line on, and one stray word in it
// is an error at the other end. `npm run` prints two lines of its own there, so an
// agent is set up with the command above, or with `npm run --silent headless --`.
//
// Nor is stderr private: a client may show it to its agent. The app's own code logs
// there as it does in the app, with paths and whole errors, so here each line is
// cleaned like anything else an agent is sent. An error keeps what it says and the
// first places it passed through; what else it carries, an address with a key in it
// for one, is left out.
const { clean } = require('./shape')

function said(value) {
  if (!(value instanceof Error)) return clean(value)
  const { message, stack = '' } = value
  const at = message ? stack.indexOf(message) : -1
  const frames = at < 0 ? [] : stack.slice(at + message.length).split('\n').filter(line => /^\s+at /.test(line)).slice(0, 3)
  return [message || value.name, ...frames.map(line => line.trim())].map(clean).join(' ')
}
// The console's own, which does not mind that nobody is reading any more.
const write = console.error
for (const name of ['log', 'info', 'debug', 'warn', 'error']) {
  console[name] = (...args) => write('%s', args.map(said).join(' '))
}

const os = require('os')
const { parseArgs } = require('util')
const http = require('../main/http')
const mediaTypes = require('../main/media')
const scansRepo = require('../main/db/repo/scans')
const { createDiskWork } = require('../main/disk-work')
const { createOperations, createEvents } = require('../main/operations')
const { openSandbox } = require('./sandbox')
const { createSandboxMoves } = require('./sandbox-moves')
const { createAgentServer } = require('./server')

// How long what has been written is waited for, once there is nobody to ask for
// more. Whoever has gone may have left the other end open and unread.
const LAST_WORDS_MS = 2000

function options() {
  try {
    return parseArgs({ options: { dir: { type: 'string' }, offline: { type: 'boolean' }, keep: { type: 'boolean' } } }).values
  } catch (err) {
    console.error(err.message)
    console.error('Usage: node src/agent/headless.js [--dir <sandbox>] [--offline] [--keep]')
    process.exit(2)
  }
}

async function start() {
  const { dir, offline, keep } = options()
  if (offline) http.setOffline(true)
  // Everything here is for an agent, scans included. What is in the cache of a kept
  // sandbox is still read, which is how these types are tried out.
  for (const { notForAgents } of mediaTypes.list()) {
    if (notForAgents) http.refuseHost(notForAgents.host, notForAgents.why)
  }
  // Said either way: npm keeps an `--offline` with no `--` before it for itself.
  console.error(offline ? 'offline: no provider is asked anything' : 'online: providers are asked')

  const sandbox = openSandbox({ dir, keep })
  // However the process ends, short of being killed outright.
  process.on('exit', () => {
    try {
      sandbox.close()
    } catch (err) {
      console.error(err.message)
    }
  })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
    // Windows has no SIGQUIT.
    if (os.constants.signals[signal]) process.on(signal, () => process.exit(128 + os.constants.signals[signal]))
  }

  // As the app does when it starts: nothing is scanning yet, so a scan in a
  // sandbox used before that says it is was cut off.
  scansRepo.settleInterrupted(sandbox.db)

  // An empty host: with no `saveFile`, nothing can be written past the sandbox.
  const events = createEvents()
  const operations = createOperations({ db: sandbox.db, work: createDiskWork(), host: {}, events })
  const sandboxMoves = createSandboxMoves(operations, sandbox)
  // Nor is anything moving. Waited for, since what is on the disk may not be what a
  // batch that was cut off left in the database. A client's first words keep.
  await sandboxMoves.settleInterrupted()
  const server = createAgentServer({ operations, events, sandboxMoves })
  server.connect({
    input: process.stdin,
    output: process.stdout,
    // Once what has been written is on its way, or is not going to be.
    onClose() {
      setTimeout(() => process.exit(), LAST_WORDS_MS)
      process.stdout.write('', () => process.exit())
    },
  })
  console.error(`Sandbox: ${sandbox.dir}`)
}

start().catch(err => {
  console.error(err.message)
  process.exit(1)
})
