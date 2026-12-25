const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const { createListener } = require('../src/agent/listener')
const { chooseSocket } = require('../src/agent/endpoint')
const { folder, fileIn, told, until, echo, door, knock, password, enter } = require('./support/door')

const WINDOWS = process.platform === 'win32'
const UNIX = { skip: WINDOWS && 'there are no modes, links or socket files on Windows' }
const modeOf = file => fs.lstatSync(file).mode & 0o777
const HEX = 'a'.repeat(64)

// --- where it is ----------------------------------------------------------------

test('door: the file says where the app is, with a token that is new each time', async t => {
  const { dir, start, stop } = door(t)
  assert.equal(await start(), true)
  const first = told(dir)
  assert.deepEqual(Object.keys(first), ['version', 'socket', 'token', 'pid'])
  assert.deepEqual([first.version, first.pid], [1, process.pid])
  assert.match(first.token, /^[0-9a-f]{64}$/)
  await enter(t, dir)
  await stop()
  assert.ok(!fs.existsSync(fileIn(dir)))
  assert.equal(await start(), true)
  const second = told(dir)
  assert.ok(second.token !== first.token && second.socket !== first.socket)
  await enter(t, dir)
})

test('door: a pipe on Windows has a long name nobody could guess', { skip: !WINDOWS }, async t => {
  const { dir, start } = door(t)
  await start()
  assert.match(told(dir).socket, /^\\\\\.\\pipe\\snail-wrangler-[0-9a-f]{32}$/)
  assert.ok(!fs.existsSync(path.join(dir, 'agent')))
})

test('door: nobody else can look into the folder, or read the file, or connect', UNIX, async t => {
  // Whatever the umask, and from the moment each exists: what is there while it is
  // being made is looked at as it is made.
  const before = process.umask(0)
  t.after(() => process.umask(before))
  const seen = []
  const { listen } = net.Server.prototype
  t.mock.method(net.Server.prototype, 'listen', function (socket, ...rest) {
    seen.push(['folder', modeOf(path.dirname(socket))])
    return listen.call(this, socket, ...rest)
  })
  const { renameSync } = fs
  t.mock.method(fs, 'renameSync', (from, to) => { seen.push(['file', modeOf(from)]); return renameSync(from, to) })
  const { dir, start } = door(t)
  await start()
  assert.deepEqual(seen, [['folder', 0o700], ['file', 0o600]])
  const { socket } = told(dir)
  assert.equal(path.dirname(socket), path.join(dir, 'agent'))
  assert.deepEqual([path.dirname(socket), socket, fileIn(dir)].map(modeOf), [0o700, 0o600, 0o600])
})

test('door: a folder that was open to others is closed to them', UNIX, async t => {
  const { dir, start } = door(t)
  fs.mkdirSync(path.join(dir, 'agent'))
  fs.chmodSync(path.join(dir, 'agent'), 0o777)
  await start()
  assert.equal(modeOf(path.join(dir, 'agent')), 0o700)
})

test('door: a link or a file where the folder should be is left alone, and nobody is let in', UNIX, async t => {
  for (const put of [(at, other) => fs.symlinkSync(other, at), at => fs.writeFileSync(at, 'mine')]) {
    const { dir, start } = door(t)
    const other = folder()
    fs.chmodSync(other, 0o755)
    const at = path.join(dir, 'agent')
    put(at, other)
    const was = fs.lstatSync(at)
    await assert.rejects(start(), /is not a folder/)
    assert.equal(fs.lstatSync(at).ino, was.ino)
    assert.deepEqual([modeOf(other), fs.readdirSync(other), fs.existsSync(fileIn(dir))], [0o755, [], false])
    fs.rmSync(at)
    assert.equal(await start(), true, 'and it can be tried again')
  }
})

test('door: links left where its files go are replaced, and not followed', UNIX, async t => {
  const { dir, start } = door(t)
  const victim = path.join(folder(), 'victim')
  fs.writeFileSync(victim, 'mine')
  fs.symlinkSync(victim, fileIn(dir))
  fs.symlinkSync(victim, path.join(dir, `.agent-access.json.${process.pid}.tmp`))
  await start()
  assert.equal(fs.readFileSync(victim, 'utf8'), 'mine')
  assert.ok(fs.lstatSync(fileIn(dir)).isFile())
  assert.equal(modeOf(fileIn(dir)), 0o600)
  await enter(t, dir)
})

test('door: a folder that is another user\'s, or anybody\'s, is not used', UNIX, async t => {
  const { dir, start } = door(t)
  fs.chmodSync(dir, 0o777)
  await assert.rejects(start(), /Everybody on this computer can write/)
  fs.chmodSync(dir, 0o700)
  // Nobody here can give a folder away, so this is somebody else instead.
  const { mock } = t.mock.method(process, 'getuid', () => 54321)
  await assert.rejects(start(), /belongs to another user/)
  mock.restore()
  assert.deepEqual(fs.readdirSync(dir), [])
  // The one inside it, with the app's own all right.
  fs.mkdirSync(path.join(dir, 'agent'))
  const { lstatSync } = fs
  t.mock.method(fs, 'lstatSync', (...args) => Object.assign(lstatSync(...args), { uid: 54321 }))
  await assert.rejects(start(), /agent belongs to another user/)
})

test('door: with a path too long for a socket it goes in the temp folder', UNIX, async t => {
  const dir = path.join(folder(), 'long'.repeat(30))
  const { start, stop } = door(t, { dir })
  await start()
  const { socket } = told(dir)
  const home = path.dirname(socket)
  assert.equal(path.dirname(home), os.tmpdir())
  assert.ok(Buffer.byteLength(socket) <= 100)
  assert.deepEqual([home, socket].map(modeOf), [0o700, 0o600])
  await enter(t, dir)
  await stop()
  assert.deepEqual([fs.existsSync(home), fs.readdirSync(dir)], [false, []])
})

test('door: a path is measured in bytes, and with nowhere short enough it says so', UNIX, async t => {
  const dir = path.join(folder(), 'é'.repeat(40))
  fs.mkdirSync(dir)
  const socket = chooseSocket(dir)
  t.after(() => fs.rmSync(path.dirname(socket), { recursive: true }))
  assert.notEqual(path.dirname(path.dirname(socket)), dir)
  t.mock.method(os, 'tmpdir', () => dir)
  await assert.rejects(door(t, { dir }).start(), /too long for a socket/)
  assert.deepEqual(fs.readdirSync(dir), [])
})

// --- what was there before ---------------------------------------------------------

// An app of its own, killed outright.
async function crashed(dir) {
  const script = `require(${JSON.stringify(require.resolve('../src/agent/listener'))}).createListener({ dir: ${JSON.stringify(dir)}, onConnection() {} }).start().then(() => console.log('up'))`
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise(resolve => child.stdout.once('data', resolve))
  const left = told(dir)
  child.kill('SIGKILL')
  await new Promise(resolve => child.on('close', resolve))
  return left
}

test('door: what a crash left is cleared away', async t => {
  for (const dir of [folder(), path.join(folder(), 'long'.repeat(30))]) {
    const left = await crashed(dir)
    assert.equal(told(dir).token, left.token, 'it is all still there')
    if (!WINDOWS) assert.ok(fs.lstatSync(left.socket).isSocket())
    const { start } = door(t, { dir })
    assert.equal(await start(), true)
    assert.notEqual(told(dir).token, left.token)
    if (!WINDOWS) assert.ok(!fs.existsSync(left.socket))
    await enter(t, dir)
  }
})

test('door: whatever else the old file names is left alone', UNIX, async t => {
  const dir = folder()
  const inside = path.join(dir, 'agent', 'notes')
  const outside = path.join(folder(), 's')
  fs.mkdirSync(path.dirname(inside), { mode: 0o700 })
  fs.writeFileSync(inside, 'mine')
  const link = path.join(dir, 'agent', 'link')
  const other = net.createServer().listen(outside)
  t.after(() => other.close())
  await new Promise(resolve => other.on('listening', resolve))
  fs.symlinkSync(outside, link)
  for (const socket of [inside, link, outside]) {
    // A process that has gone, so nothing is asked of the socket.
    fs.writeFileSync(fileIn(dir), JSON.stringify({ version: 1, socket, token: HEX, pid: 2 ** 30 }), { mode: 0o600 })
    const { start, stop } = door(t, { dir })
    assert.equal(await start(), true)
    await stop()
    assert.equal(fs.readFileSync(inside, 'utf8'), 'mine')
    assert.ok(fs.lstatSync(link).isSymbolicLink() && fs.lstatSync(outside).isSocket())
  }
})

// Everything an old file could have removed that is not the app's to remove.
test('door: a forged file cannot have another program\'s socket or folder removed', UNIX, async t => {
  const dir = folder()
  const elsewhere = folder()
  const listen = async socket => {
    fs.mkdirSync(path.dirname(socket), { recursive: true })
    const server = net.createServer().listen(socket)
    t.after(() => server.close())
    await new Promise(resolve => server.on('listening', resolve))
    return socket
  }
  const temp = name => {
    const at = path.join(os.tmpdir(), name)
    t.after(() => fs.rmSync(at, { recursive: true, force: true }))
    return at
  }
  fs.mkdirSync(temp('snail-wrangler-empty'))
  // Named as the app would, and really somewhere else.
  await listen(path.join(elsewhere, 'real', '0123abcd'))
  fs.symlinkSync(path.join(elsewhere, 'real'), temp('snail-wrangler-linked'))
  const sockets = [
    await listen(path.join(elsewhere, 'snail-wrangler-mine', 's')),
    await listen(path.join(elsewhere, 'snail-wrangler-abcdef', '0123abcd')),
    await listen(path.join(temp('snail-wrangler-mine12'), 's')),
    await listen(path.join(temp('snail-wrangler-toolong'), '0123abcd')),
    await listen(path.join(dir, 'agent', 'other')),
    path.join(os.tmpdir(), 'snail-wrangler-linked', '0123abcd'),
  ]
  const forged = async (at, socket) => {
    fs.writeFileSync(fileIn(at), JSON.stringify({ version: 1, socket, token: HEX, pid: 2 ** 30 }), { mode: 0o600 })
    const one = door(t, { dir: at })
    await one.start().catch(() => {})
    await one.stop()
  }
  for (const socket of sockets) {
    await forged(dir, socket)
    assert.ok(fs.lstatSync(socket).isSocket(), socket)
  }
  for (const name of ['snail-wrangler-empty', 'snail-wrangler-linked']) {
    await forged(dir, path.join(os.tmpdir(), name, '0123abcd'))
    assert.ok(fs.lstatSync(path.join(os.tmpdir(), name)), name)
  }
  // The folder for the socket itself being a link to somewhere else.
  const linked = folder()
  fs.symlinkSync(path.join(elsewhere, 'real'), path.join(linked, 'agent'))
  await forged(linked, path.join(linked, 'agent', '0123abcd'))
  assert.ok(fs.lstatSync(path.join(elsewhere, 'real', '0123abcd')).isSocket())
})

test('door: half a file left by a crash is removed, and one being written is not', async t => {
  const { dir, start } = door(t)
  const [dead, alive] = [2 ** 30, process.ppid].map(pid => path.join(dir, `.agent-access.json.${pid}.tmp`))
  fs.writeFileSync(dead, HEX)
  fs.writeFileSync(alive, HEX)
  await start()
  assert.deepEqual([dead, alive].map(file => fs.existsSync(file)), [false, true])
})

test('door: a pipe left where the file goes does not hold the app up', UNIX, () => {
  const dir = folder()
  execFileSync('mkfifo', ['-m', '600', fileIn(dir)])
  const script = `
    const door = require(${JSON.stringify(require.resolve('../src/agent/listener'))}).createListener({ dir: ${JSON.stringify(dir)}, onConnection() {} })
    door.start().then(() => { console.log(require('fs').lstatSync(${JSON.stringify(fileIn(dir))}).isFile()); door.stop() })`
  assert.equal(execFileSync(process.execPath, ['-e', script], { timeout: 10000, encoding: 'utf8' }).trim(), 'true')
})

test('door: an old file with nonsense in it, or a folder there, is no reason to crash', async t => {
  for (const text of ['', '{', 'null', '[]', '{"version":1}', '{"version":2,"socket":"x","token":"x","pid":1}', 'x'.repeat(9000)]) {
    const { dir, start, stop } = door(t)
    fs.writeFileSync(fileIn(dir), text)
    assert.equal(await start(), true, text.slice(0, 20))
    await stop()
  }
  const { dir, start } = door(t)
  fs.mkdirSync(fileIn(dir))
  await assert.rejects(start())
  assert.deepEqual(fs.readdirSync(dir).filter(name => name !== 'agent'), ['agent-access.json'])
  if (!WINDOWS) assert.deepEqual(fs.readdirSync(path.join(dir, 'agent')), [], 'and what was begun is gone')
})

test('door: a second copy of the app leaves the first one as it was', async t => {
  const first = door(t)
  await first.start()
  const agent = await enter(t, first.dir)
  const was = fs.readFileSync(fileIn(first.dir), 'utf8')
  const second = createListener({ dir: first.dir, onConnection: echo })
  await assert.rejects(second.start(), /Another copy of Snail Wrangler/)
  await second.stop()
  assert.equal(fs.readFileSync(fileIn(first.dir), 'utf8'), was)
  await enter(t, first.dir)
  agent.client.write('still\n')
  await until(() => agent.heard() === 'hello\nstill\n', 'an answer')
})

test('door: two that start at the same moment do not take each other\'s socket or file', async t => {
  const dir = folder()
  const both = [door(t, { dir }), door(t, { dir })]
  const results = await Promise.allSettled(both.map(one => one.start()))
  assert.ok(results.some(r => r.value === true))
  const { token } = told(dir)
  await enter(t, dir)
  // Whichever wrote the file last is the one it names, and the other going changes nothing.
  const named = both.find(one => one.connected() > 0)
  await both.find(one => one !== named).stop()
  assert.equal(told(dir).token, token)
  await enter(t, dir)
  await named.stop()
  assert.ok(!fs.existsSync(fileIn(dir)))
})

// --- who is let in ------------------------------------------------------------------

test('door: only the token gets in, and nothing is said to anybody else', async t => {
  let count = 0
  const { dir, start } = door(t, { onConnection: one => { count++; echo(one) } })
  await start()
  const { token } = told(dir)
  const wrong = [
    '\n', 'null\n', '[]\n', '{}\n', '{"token":null}\n', `{"token":["${token}"]}\n`, `${token}\n`, `"${token}"\n`,
    `{"token":"${HEX}"}\n`, `{"token":"${token.slice(1)}"}\n`, `{"token":"${token}x"}\n`, `{"token":"${token.toUpperCase()}x"}\n`, '{"token":""}\n',
    `{"jsonrpc":"2.0","id":1,"method":"initialize"}\n${password(dir)}`, '\0\xff\n',
    // Right, but in too long a line, ended or not.
    `${' '.repeat(1024)}${password(dir)}`, 'x'.repeat(5000),
  ]
  await Promise.all(wrong.map(async line => {
    const { client, closed, heard } = knock(t, dir)
    client.write(line)
    await closed
    assert.equal(heard(), '', JSON.stringify(line.slice(0, 40)))
  }))
  assert.equal(count, 0)
  await enter(t, dir)
})

test('door: the token is compared in the same time whatever was sent', async t => {
  const { mock } = t.mock.method(crypto, 'timingSafeEqual')
  const { dir, start } = door(t)
  await start()
  const { token } = told(dir)
  const tries = ['x', '', token.slice(0, 63), `${token}${token}`, HEX]
  for (const wrong of tries) {
    const { client, closed } = knock(t, dir)
    client.write(`${JSON.stringify({ token: wrong })}\n`)
    await closed
  }
  assert.deepEqual(mock.calls.map(call => call.arguments.map(part => part.length)), tries.map(() => [32, 32]))
  assert.ok(mock.calls.every(call => call.result === false))
})

test('door: whoever sends no token in time is closed, however busy they look, and holds nobody up', async t => {
  const { dir, start, connected } = door(t, { tokenMs: 5000 })
  await start()
  const line = password(dir)
  const began = Date.now()
  const silent = knock(t, dir)
  const slow = knock(t, dir)
  let at = 0
  const drip = setInterval(() => { if (at < line.length - 1) slow.client.write(line[at++]) }, 50)
  t.after(() => clearInterval(drip))
  await enter(t, dir)
  assert.ok(Date.now() - began < 5000, 'somebody else was let in meanwhile')
  await Promise.all([silent.closed, slow.closed])
  clearInterval(drip)
  assert.deepEqual([silent.heard(), slow.heard()], ['', ''])
  assert.equal(connected(), 1, 'and the one let in stays, long after')
})

test('door: a token that comes a byte at a time is a token', async t => {
  const { dir, start } = door(t)
  await start()
  const { client, heard } = knock(t, dir)
  for (const byte of Buffer.from(`${password(dir)}høy 🎧\n`)) {
    client.write(Buffer.from([byte]))
    await new Promise(resolve => setImmediate(resolve))
  }
  await until(() => heard() === 'høy 🎧\n', 'an answer')
})

test('door: the first message can come with the token, whole or in part', async t => {
  const { dir, start } = door(t)
  await start()
  const message = Buffer.from(`${password(dir)}høy 🎧\n`)
  // Cut everywhere from the end of the token on, through the middle of characters.
  for (let cut = message.indexOf('\n'); cut < message.length; cut++) {
    const { client, heard } = knock(t, dir)
    client.write(message.subarray(0, cut))
    await new Promise(resolve => setTimeout(resolve, 5))
    client.write(message.subarray(cut))
    await until(() => heard() === 'høy 🎧\n', `an answer to one cut at ${cut}`)
    client.end()
  }
})

test('door: eight agents at once, and a place is free again when one leaves', async t => {
  const { dir, start, connected } = door(t)
  await start()
  const agents = []
  for (let i = 0; i < 8; i++) agents.push(await enter(t, dir))
  assert.equal(connected(), 8)
  const ninth = knock(t, dir)
  ninth.client.write(`${password(dir)}hello\n`)
  await ninth.closed
  assert.equal(ninth.heard(), '')
  agents[0].client.end()
  await agents[0].closed
  await until(() => connected() === 7, 'its place being free')
  await enter(t, dir)
})

test('door: a crowd that says nothing takes nobody\'s place', async t => {
  // With no deadline to thin them out: it is the limit that does it.
  const { dir, start, connected } = door(t, { tokenMs: 600000 })
  await start()
  const crowd = Array.from({ length: 80 }, () => knock(t, dir))
  await enter(t, dir)
  // Those who came first made room for the last. Windows does not take them in the order
  // they knocked in, so it can be any of them.
  const left = () => crowd.filter(one => !one.client.destroyed).length
  await until(() => left() <= 32, 'no more than there may be being left')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(connected(), 1)
  assert.ok(crowd.every(one => one.heard() === ''))
  // The one let in was one of them for a moment, and may have been the last.
  assert.ok([31, 32].includes(left()), `${left()} are left`)
})

test('door: an agent that reads nothing is not read from either, and holds nobody up', async t => {
  let read = 0
  const { dir, start } = door(t, { onConnection({ input, output, onClose }) {
    input.on('data', chunk => { read += chunk.length; output.write(Buffer.alloc(chunk.length * 10, 'x')) })
    input.on('end', onClose)
  } })
  await start()
  const { client } = knock(t, dir)
  client.pause()
  client.write(password(dir))
  client.write(Buffer.alloc(20e6, 'y'))
  await until(() => read > 0, 'anything being read')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.ok(read < 2e6, `${read} bytes were read`)
  const other = knock(t, dir)
  other.client.write(`${password(dir)}hello\n`)
  await until(() => other.heard().length === 60, 'the other one\'s answer')
  client.resume()
  await until(() => read >= 20e6, 'the rest being read once there is room')
})

test('door: one that is leaving, and does not read what it is owed, is cut off', async t => {
  const { dir, start, connected } = door(t, { onConnection({ input, output, onClose }) {
    input.once('data', () => { output.write(Buffer.alloc(20e6)); onClose() })
  } })
  await start()
  const { client } = knock(t, dir)
  client.pause()
  client.write(`${password(dir)}hello\n`)
  await until(() => connected() === 1, 'it being let in')
  await until(() => connected() === 0, 'it being cut off')
})

test('door: an agent that cannot be served is closed, and the app and the others go on', async t => {
  const said = t.mock.method(console, 'error', () => {})
  let fail = true
  const { dir, start } = door(t, { onConnection(one) { if (fail) throw new Error('no such module'); echo(one) } })
  await start()
  const { client, closed } = knock(t, dir)
  client.write(password(dir))
  await closed
  assert.deepEqual(said.mock.calls.map(call => call.arguments), [['[agent]', 'no such module']])
  fail = false
  await enter(t, dir)
})

// --- stopping -----------------------------------------------------------------------

test('door: stopping shuts everything at once, whoever is there', async t => {
  const { dir, start, stop, connected } = door(t)
  await start()
  const { socket } = told(dir)
  const agent = await enter(t, dir)
  const silent = knock(t, dir)
  const half = knock(t, dir)
  half.client.write(password(dir).slice(0, 20))
  await until(() => half.client.bytesWritten > 0 && !silent.client.connecting, 'them being there')
  const first = stop()
  // Before anything is waited for: an app that is quitting does not wait.
  assert.ok(!fs.existsSync(fileIn(dir)))
  if (!WINDOWS) assert.ok(!fs.existsSync(socket))
  assert.equal(connected(), 0)
  await Promise.all([first, stop(), agent.closed, silent.closed, half.closed])
  await stop()
  const late = knock(t, dir, socket)
  await late.closed
  assert.equal(late.heard(), '')
})

test('door: whatever cannot be removed, everything else is shut and nothing is thrown', async t => {
  const said = t.mock.method(console, 'error', () => {})
  for (const what of ['rmSync', 'unlinkSync', 'rmdirSync']) {
    const { dir, start, stop, connected } = door(t)
    await start()
    const { socket } = told(dir)
    const agent = await enter(t, dir)
    const { mock } = t.mock.method(fs, what, () => { throw new Error(`${what} may not`) })
    const stopped = stop()
    await stopped
    mock.restore()
    await agent.closed
    assert.equal(connected(), 0)
    const late = knock(t, dir, socket)
    await late.closed
    assert.equal(late.client.bytesRead, 0)
    assert.equal(fs.existsSync(fileIn(dir)), what === 'rmSync', what)
  }
  assert.deepEqual(said.mock.calls.map(call => call.arguments), [['[agent]', 'rmSync may not']])
})

test('door: one that arrives as it stops is not let in, and one that cannot be accepted ends nothing', async t => {
  const said = t.mock.method(console, 'error', () => {})
  const { createServer } = net
  let server
  t.mock.method(net, 'createServer', (...args) => (server = createServer(...args)))
  const { dir, start, stop } = door(t)
  await start()
  server.emit('error', new Error('accept EMFILE'))
  assert.deepEqual(said.mock.calls.map(call => call.arguments), [['[agent]', 'accept EMFILE']])
  await enter(t, dir)
  await stop()
  const late = new net.Socket()
  server.emit('connection', late)
  assert.ok(late.destroyed)
})

test('door: it can be stopped at any moment while it starts', async t => {
  // From before anything has been done to after all of it, a turn at a time, with and
  // without something to clear away first.
  for (const old of [false, true]) {
    for (let turns = 0; turns < 12; turns++) {
      const { dir, start, stop, connected } = door(t)
      if (old) fs.writeFileSync(fileIn(dir), JSON.stringify({ version: 1, socket: WINDOWS ? '\\\\.\\pipe\\sw-nobody' : path.join(dir, 'agent', 'x'), token: HEX, pid: process.pid }), { mode: 0o600 })
      const starting = start()
      assert.equal(start(), starting, 'starting twice is starting once')
      for (let i = 0; i < turns; i++) await (i % 2 ? new Promise(resolve => setImmediate(resolve)) : null)
      const stopped = stop()
      assert.equal(typeof await starting, 'boolean')
      await stopped
      assert.equal(connected(), 0)
      const left = fs.readdirSync(dir, { recursive: true }).filter(name => name !== 'agent')
      assert.ok(left.length === 0 || (old && left.join() === 'agent-access.json' && told(dir).token === HEX), `after ${turns}: ${left}`)
      // And started again while the last is still going.
      const again = start()
      stop()
      const third = start()
      assert.deepEqual([await again, await third], [false, true])
      await enter(t, dir)
      await stop()
    }
  }
})

test('door: once it is stopped nothing keeps the process going', () => {
  const dir = folder()
  const script = `
    const net = require('net'), fs = require('fs')
    const { createListener } = require(${JSON.stringify(require.resolve('../src/agent/listener'))})
    const door = createListener({ dir: ${JSON.stringify(dir)}, onConnection() {} })
    door.start().then(() => {
      const { socket, token } = JSON.parse(fs.readFileSync(${JSON.stringify(fileIn(dir))}, 'utf8'))
      const client = net.connect(socket, () => { client.write(JSON.stringify({ token }) + '\\n'); setTimeout(() => door.stop(), 100) })
      net.connect(socket).on('error', () => {})
    })`
  execFileSync(process.execPath, ['-e', script], { timeout: 4000 })
  assert.ok(!fs.existsSync(fileIn(dir)))
})
