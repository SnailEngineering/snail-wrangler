// The door agents come in by, in a temp folder, and somebody to knock at it.
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { createListener } = require('../../src/agent/listener')

// Short names: a socket's path has room for about a hundred bytes.
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'd-'))
const fileIn = dir => path.join(dir, 'agent-access.json')
const told = dir => JSON.parse(fs.readFileSync(fileIn(dir), 'utf8'))

async function until(is, what = 'it') {
  for (let i = 0; i < 1000; i++) {
    if (await is()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`${typeof what === 'function' ? what() : what} never happened`)
}

// Says back whatever it is sent, unless told to do something else.
function echo({ input, output, onClose }) {
  input.on('data', chunk => output.write(chunk))
  input.on('end', onClose)
}

function door(t, { dir = folder(), onConnection = echo, ...more } = {}) {
  const listener = createListener({ dir, onConnection, ...more })
  t.after(() => listener.stop())
  return { ...listener, dir }
}

// A connection, with what it has heard so far and a promise of its end.
function knock(t, dir, socket = told(dir).socket) {
  const client = net.connect(socket)
  t.after(() => client.destroy())
  const heard = []
  client.on('data', chunk => heard.push(chunk))
  let wrong = null
  client.on('error', err => { wrong = err.code })
  const closed = new Promise(resolve => client.on('close', resolve))
  return { client, closed, wrong: () => wrong ?? (client.destroyed ? 'closed' : client.connecting ? 'connecting' : 'open'), heard: () => Buffer.concat(heard).toString('utf8') }
}

const password = dir => `${JSON.stringify({ token: told(dir).token })}\n`

// Let in, and heard back from.
async function enter(t, dir) {
  const visitor = knock(t, dir)
  visitor.client.write(`${password(dir)}hello\n`)
  await until(() => visitor.heard() === 'hello\n', () => `an answer (${visitor.wrong()})`)
  return visitor
}

module.exports = { folder, fileIn, told, until, echo, door, knock, password, enter }
