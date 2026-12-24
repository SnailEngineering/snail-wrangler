#!/usr/bin/env node
// An MCP server with no window, on a throwaway profile, over stdin and stdout.
//
//   node src/agent/headless.js [--dir <sandbox>] [--offline] [--keep]
//
//   --dir      a sandbox an earlier run kept, instead of a new one
//   --offline  ask no provider anything
//   --keep     leave a new sandbox there afterwards
//
// `SNAIL_TMDB_KEY` in the environment is the key for films and television.
//
// Stdout belongs to the protocol from the first line on, and one stray word in it
// is an error at the other end. `npm run` prints two lines of its own there, so an
// agent is set up with the command above, or with `npm run --silent headless --`.
for (const name of ['log', 'info', 'debug']) console[name] = console.error

const os = require('os')
const { parseArgs } = require('util')
const http = require('../main/http')
const scansRepo = require('../main/db/repo/scans')
const { createDiskWork } = require('../main/disk-work')
const { createOperations } = require('../main/operations')
const { openSandbox } = require('./sandbox')
const { createSandboxMoves } = require('./sandbox-moves')
const { createAgentServer } = require('./server')

function options() {
  try {
    return parseArgs({ options: { dir: { type: 'string' }, offline: { type: 'boolean' }, keep: { type: 'boolean' } } }).values
  } catch (err) {
    console.error(`${err.message}\nUsage: node src/agent/headless.js [--dir <sandbox>] [--offline] [--keep]`)
    process.exit(2)
  }
}

function start() {
  const { dir, offline, keep } = options()
  if (offline) http.setOffline(true)

  const sandbox = openSandbox({ dir, keep })
  // However the process ends, short of being killed outright.
  process.on('exit', () => {
    try {
      sandbox.close()
    } catch (err) {
      console.error(err.message)
    }
  })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => process.exit(128 + os.constants.signals[signal]))
  }

  // As the app does when it starts: nothing is scanning yet, so a scan in a
  // sandbox used before that says it is was cut off.
  scansRepo.settleInterrupted(sandbox.db)

  // An empty host: with no `saveFile`, nothing can be written past the sandbox.
  const operations = createOperations({ db: sandbox.db, work: createDiskWork(), host: {} })
  const server = createAgentServer({ operations, sandboxMoves: createSandboxMoves(operations, sandbox) })
  server.connect({
    input: process.stdin,
    output: process.stdout,
    // Once what has been written is on its way.
    onClose: () => process.stdout.write('', () => process.exit()),
  })
  console.error(`Sandbox: ${sandbox.dir}`)
}

try {
  start()
} catch (err) {
  console.error(err.message)
  process.exit(1)
}
