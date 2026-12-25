const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { builtinModules } = require('node:module')
const net = require('node:net')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const { createOperations, createEvents } = require('../src/main/operations')
const { createDiskWork } = require('../src/main/disk-work')
const { openSandbox } = require('../src/agent/sandbox')
const { createSandboxMoves } = require('../src/agent/sandbox-moves')
const { createAgentServer } = require('../src/agent/server')
const { connect } = require('./support/mcp')
const { folder, fileIn, told, until, door, knock, password } = require('./support/door')

// The real launcher in a process of its own, and the app's end of it in this one.
const LAUNCHER = path.join(__dirname, '../src/agent/launcher.js')
const WINDOWS = process.platform === 'win32'

function launch(t, args, before = []) {
  const child = spawn(process.execPath, [...before, LAUNCHER, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL'))
  child.stdin.on('error', () => {})
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk })
  const code = new Promise(resolve => child.on('exit', resolve))
  const ended = new Promise(resolve => child.on('close', resolve))
  return { child, code, ended, errors: () => errors }
}
const launchAt = (t, dir, before) => launch(t, ['--endpoint', fileIn(dir)], before)

// One that is expected to say why it will not, and nothing on stdout.
async function refused(t, args, before) {
  const launcher = launch(t, args, before)
  let out = ''
  launcher.child.stdout.on('data', chunk => { out += chunk })
  const code = await launcher.ended
  assert.equal(out, '')
  assert.doesNotMatch(launcher.errors(), /\n\s+at |Error:/, 'words for a person')
  return { code, said: launcher.errors() }
}

const probe = source => {
  const file = path.join(folder(), 'probe.js')
  fs.writeFileSync(file, source)
  return ['--require', file]
}

test('launcher: an agent of either kind talks to a sandbox through it', async t => {
  const sandbox = openSandbox()
  t.after(() => sandbox.close())
  const events = createEvents()
  const operations = createOperations({ db: sandbox.db, work: createDiskWork(), host: {}, events })
  const server = createAgentServer({ operations, events, sandboxMoves: createSandboxMoves(operations, sandbox) })
  t.after(() => server.close())
  const { dir, start, connected } = door(t, { onConnection: server.connect })
  await start()
  const name = 'Bücher 🎧'
  fs.mkdirSync(path.join(sandbox.libraries, 'shelf'))
  await Promise.all(['handshake', 'newest'].map(async era => {
    const launcher = launchAt(t, dir)
    const client = connect({ send: launcher.child.stdin, receive: launcher.child.stdout, era })
    assert.match((await client.open()).instructions, /This is a sandbox/)
    const { result: { tools } } = await client.request('tools/list')
    assert.ok(tools.some(tool => tool.name === 'find_items'))
    await client.ask('create_library', { media_type: 'audiobooks', folder: 'shelf', name })
    assert.deepEqual((await client.ask('list_libraries')).libraries.map(l => l.name), [name])
    launcher.child.stdin.end()
    assert.equal(await launcher.ended, 0)
    assert.deepEqual([launcher.errors(), client.unread()], ['', ''])
    assert.ok(client.lines.every(line => JSON.parse(line).jsonrpc === '2.0'))
  }))
  await until(() => connected() === 0, 'the app hearing that they left')

  // A message that is too long ends that connection, and the place is free again.
  const said = t.mock.method(console, 'error', () => {})
  const long = launchAt(t, dir)
  long.child.stdout.resume()
  long.child.stdin.write('x'.repeat(1.5 * 1024 * 1024))
  assert.equal(await long.ended, 1)
  assert.equal(connected(), 0)
  assert.ok(said.mock.callCount() > 0)
})

test('launcher: with nothing to connect to it says what to do', async t => {
  const { dir, start, stop } = door(t)
  const off = await refused(t, ['--endpoint', fileIn(dir)])
  assert.deepEqual([off.code, /not running, or agent access is turned off/.test(off.said)], [1, true])

  // An earlier run's file, by a process that has gone, and by one whose number is
  // somebody else's now.
  await start()
  const left = told(dir)
  await stop()
  for (const pid of [2 ** 30, process.pid]) {
    fs.writeFileSync(fileIn(dir), JSON.stringify({ ...left, pid }), { mode: 0o600 })
    const { code, said } = await refused(t, ['--endpoint', fileIn(dir)])
    assert.equal(code, 1)
    assert.match(said, /not running\. What it left behind is from an earlier run/)
    assert.ok(!said.includes(left.token) && !said.includes(left.socket))
  }
  for (const args of [[], ['--endpoint'], ['--endpoint', ''], ['--other', 'x'], ['--endpoint', 'x', 'y']]) {
    const { code, said } = await refused(t, args)
    assert.deepEqual([code, said], [2, 'Usage: node launcher.js --endpoint <file>\n'])
  }
})

test('launcher: once the app has gone, whoever took its place is not listened to', async t => {
  const { dir, start } = door(t)
  await start()
  let came = 0
  const socket = WINDOWS ? `\\\\.\\pipe\\sw-fake-${process.pid}` : path.join(folder(), 's')
  const fake = net.createServer(one => { came++; one.end('{"jsonrpc":"2.0"}\n') }).listen(socket)
  t.after(() => fake.close())
  await new Promise(resolve => fake.on('listening', resolve))
  fs.writeFileSync(fileIn(dir), JSON.stringify({ ...told(dir), socket, pid: 2 ** 30 }))
  assert.match((await refused(t, ['--endpoint', fileIn(dir)])).said, /not running/)
  assert.equal(came, 0)
})

test('launcher: a file it should not believe is not used', async t => {
  const { dir, start } = door(t)
  await start()
  const file = fileIn(dir)
  const whole = fs.readFileSync(file, 'utf8')
  const at = async (args = ['--endpoint', file], before) => (await refused(t, args, before)).said
  for (const text of ['', '{', 'null', '{"version":2}', whole.replace('"version":1', '"version":2'), whole + ' '.repeat(5000)]) {
    fs.writeFileSync(file, text)
    assert.match(await at(), /not one this version/)
  }
  fs.writeFileSync(file, whole)
  assert.match(await at(['--endpoint', dir]), WINDOWS ? /not a file|could not be read/ : /not a file/)
  if (WINDOWS) return
  const link = path.join(dir, 'link')
  fs.symlinkSync(file, link)
  assert.match(await at(['--endpoint', link]), /could not be read \(ELOOP\)/)
  assert.match(await at(undefined, probe('process.getuid = () => 54321')), /belongs to another user/)
  for (const mode of [0o640, 0o604, 0o660]) {
    fs.chmodSync(file, mode)
    assert.match(await at(), /Other users can get at/)
  }
})

test('launcher: with a token that is not right any more, or no place, it says it got no answer', async t => {
  const { dir, start } = door(t)
  await start()
  const { token } = told(dir)
  fs.writeFileSync(fileIn(dir), JSON.stringify({ ...told(dir), token: 'b'.repeat(64) }))
  const { code, said } = await refused(t, ['--endpoint', fileIn(dir)])
  assert.equal(code, 1)
  assert.match(said, /closed the connection without answering/)
  assert.ok(!said.includes(token))
})

test('launcher: the token is in no argument, no environment and no output', async t => {
  const { dir, start } = door(t)
  await start()
  const { token } = told(dir)
  const report = path.join(folder(), 'seen')
  const launcher = launchAt(t, dir, probe(`process.on('exit', () => require('fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify([process.argv, process.execArgv, process.env, process.title])))`))
  let out = ''
  launcher.child.stdout.on('data', chunk => { out += chunk })
  launcher.child.stdin.write('hello\n')
  // Before it leaves: a pipe on Windows cannot be closed at one end only.
  await until(() => out === 'hello\n', 'the answer')
  launcher.child.stdin.end()
  assert.equal(await launcher.ended, 0)
  assert.ok(!(fs.readFileSync(report, 'utf8') + out + launcher.errors()).includes(token))
})

test('launcher: when the app goes away in the middle of an answer, half of it is not passed on', async t => {
  const { dir, start, stop } = door(t, { onConnection({ input, output }) {
    input.once('data', () => {
      output.write('{"id":1}\n{"id"')
      setTimeout(() => output.write(':2}\n{"id":3,"te'), 50)
    })
  } })
  await start()
  const launcher = launchAt(t, dir)
  let out = ''
  launcher.child.stdout.on('data', chunk => { out += chunk })
  launcher.child.stdin.write('hello\n')
  await until(() => out === '{"id":1}\n{"id":2}\n', 'the whole ones')
  await new Promise(resolve => setTimeout(resolve, 100))
  await stop()
  assert.equal(await launcher.ended, 1)
  assert.equal(out, '{"id":1}\n{"id":2}\n')
  assert.match(launcher.errors(), /has gone away.*cut short/)
})

test('launcher: a slow reader gets all of it, in order, and both ends wait for it', async t => {
  const line = i => `${String(i).padStart(9, '0')}${'x'.repeat(990)}\n`
  let written = 0
  const { dir, start } = door(t, { onConnection({ input, output }) {
    input.once('data', () => {
      const more = () => {
        while (written < 20000) if (!output.write(line(written++))) return output.once('drain', more)
      }
      more()
    })
  } })
  await start()
  const launcher = launchAt(t, dir)
  launcher.child.stdin.write('go\n')
  await until(() => written > 0, 'the first of it')
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.ok(written < 5000, `${written} lines were written to nobody`)
  let rest = ''
  let next = 0
  for await (const chunk of launcher.child.stdout.setEncoding('latin1')) {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()
    for (const text of lines) assert.equal(`${text}\n`, line(next++))
    if (next === 20000) break
  }
  assert.equal(rest, '')
  launcher.child.stdin.end()
  assert.equal(await launcher.code, 0)
})

test('launcher: a long message from an agent waits for an app that is busy', async t => {
  const got = []
  const { dir, start } = door(t, { onConnection({ input, output }) {
    input.on('data', chunk => {
      got.push(chunk)
      input.pause()
      setTimeout(() => input.resume(), 1)
      if (chunk.includes(10)) output.write('done\n')
    })
  } })
  await start()
  const launcher = launchAt(t, dir)
  const sent = Buffer.from(`${'🎧ø'.repeat(500000)}\n`)
  launcher.child.stdin.write(sent)
  await new Promise(resolve => launcher.child.stdout.once('data', resolve))
  assert.ok(Buffer.concat(got).equals(sent))
})

test('launcher: an agent that goes, however it goes, takes the launcher with it', async t => {
  const { dir, start, connected } = door(t)
  await start()
  const ways = {
    'stdin closed': launcher => launcher.child.stdin.end(),
    'both closed': launcher => { launcher.child.stdout.destroy(); launcher.child.stdin.destroy() },
    'stdout closed': launcher => { launcher.child.stdout.destroy(); launcher.child.stdin.write('more\n') },
    killed: launcher => launcher.child.kill('SIGKILL'),
    'told to stop': launcher => launcher.child.kill('SIGTERM'),
  }
  for (const [way, go] of Object.entries(ways)) {
    const launcher = launchAt(t, dir)
    launcher.child.stdin.write('hello\n')
    await new Promise(resolve => launcher.child.stdout.once('data', resolve))
    assert.equal(connected(), 1)
    go(launcher)
    await launcher.code
    assert.equal(launcher.errors(), '', way)
    await until(() => connected() === 0, `${way}: the app hearing of it`)
  }
})

test('launcher: with nobody reading its answers or its errors, it still ends', async t => {
  const { dir, start, stop } = door(t, { onConnection({ output }) { output.write('x\n'.repeat(5e6)) } })
  await start()
  const launcher = launchAt(t, dir)
  launcher.child.stderr.destroy()
  await new Promise(resolve => setTimeout(resolve, 300))
  launcher.child.stdin.end()
  await launcher.code
  await stop()
  const late = launchAt(t, dir)
  late.child.stderr.destroy()
  assert.equal(await late.code, 1)
})

// Its waits, a good deal shorter than they are.
const HURRIED = 'const real = setTimeout; global.setTimeout = (f, ms, ...args) => real(f, ms / 20, ...args);'
// Still there is what it is unless it ends within a time that is long for it.
const within = (ms, promise) => Promise.race([promise, new Promise(resolve => setTimeout(resolve, ms, 'still there').unref())])

test('launcher: an agent that has asked its last still gets all of a long answer, however slowly it reads', async t => {
  const answer = `${JSON.stringify({ text: 'x'.repeat(39000) })}\n`
  const { dir, start } = door(t, { onConnection({ input, output, onClose }) {
    input.once('data', () => { for (let i = 0; i < 12; i++) output.write(answer) })
    input.on('end', onClose)
  } })
  await start()
  const launcher = launchAt(t, dir)
  launcher.child.stdin.write('go\n')
  const { stdout } = launcher.child
  let got = 0
  let last = 0
  // Four seconds and more of it, twice as long as anybody is waited for who reads nothing.
  stdout.on('data', chunk => {
    if (got === 0) launcher.child.stdin.end()
    got += chunk.length
    last = chunk.at(-1)
    stdout.pause()
    setTimeout(() => stdout.resume(), chunk.length / 100)
  })
  await launcher.ended
  assert.deepEqual([got, last], [12 * answer.length, 10])
  assert.equal(await launcher.code, 0)
  assert.equal(launcher.errors(), '')
})

test('launcher: when an answer is cut because nobody read it, it does not end as if all were well', async t => {
  const { dir, start } = door(t, { onConnection({ output }) { output.write('x\n'.repeat(5e5)) } })
  await start()
  const launcher = launchAt(t, dir)
  await new Promise(resolve => launcher.child.stdout.once('readable', resolve))
  launcher.child.stdin.end()
  assert.equal(await launcher.code, 1)
  assert.match(launcher.errors(), /did not read/)
})

test('launcher: it sees an agent leave that had more to say than the app was taking', async t => {
  const { dir, start } = door(t, { onConnection({ input }) { input.pause(); input.resume = () => input } })
  await start()
  const launcher = launchAt(t, dir)
  launcher.child.stdout.resume()
  launcher.child.stdin.end('x'.repeat(2e6))
  assert.equal(await within(8000, launcher.code), 1)
})

test('launcher: it sees an agent stop listening, with nothing being said', { skip: WINDOWS && 'only tried on macOS and Linux' }, async t => {
  const { dir, start, connected } = door(t)
  await start()
  const launcher = launchAt(t, dir)
  launcher.child.stdin.write('hello\n')
  await new Promise(resolve => launcher.child.stdout.once('data', resolve))
  launcher.child.stdout.destroy()
  assert.notEqual(await within(12000, launcher.code), 'still there')
  await until(() => connected() === 0, 'its place being free')
})

test('launcher: with an app that takes its time it says so once, and goes on waiting', async t => {
  let output
  const { dir, start } = door(t, { onConnection(one) { output = one.output; one.input.resume() } })
  await start()
  const launcher = launchAt(t, dir, probe(HURRIED))
  await until(() => output, 'it being let in')
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(launcher.errors(), '', 'nothing was asked')
  launcher.child.stdin.write('hello\n')
  await until(() => launcher.errors(), 'a word about it')
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.match(launcher.errors(), /^Snail Wrangler has not answered yet[^\n]*\n$/)
  output.write('at last\n')
  assert.equal(String(await new Promise(resolve => launcher.child.stdout.once('data', resolve))), 'at last\n')
})

test('launcher: an app that cannot be connected to is not waited for longer than that', async t => {
  const { dir, start } = door(t)
  await start()
  const { code, said } = await refused(t, ['--endpoint', fileIn(dir)], probe(`${HURRIED} const net = require('net'); net.connect = () => { setInterval(() => {}, 1000); return new net.Socket() }`))
  assert.deepEqual([code, said], [1, 'Snail Wrangler is not answering.\n'])
})

test('launcher: a pipe where the file should be does not hold it up', { skip: WINDOWS && 'there are none there' }, async t => {
  const pipe = path.join(folder(), 'pipe')
  execFileSync('mkfifo', ['-m', '600', pipe])
  const launcher = launch(t, ['--endpoint', pipe])
  assert.equal(await within(8000, launcher.code), 1)
  assert.match(launcher.errors(), /is not a file/)
})

// --- an old Node ----------------------------------------------------------------------

test('launcher: a Node that is too old is told so, in words', async t => {
  for (const [version, old] of [['6.17.1', true], ['16.20.2', true], ['17.9.1', true], ['18.0.0', false]]) {
    const { code, said } = await refused(t, [], probe(`Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)} })`))
    assert.equal(code, old ? 1 : 2)
    assert.match(said, old ? new RegExp(`needs Node 18 or newer, and this is ${version}`) : /^Usage/)
  }
})

test('launcher: it loads what Node has built in, and is written so that an old one can read it', () => {
  const source = fs.readFileSync(LAUNCHER, 'utf8').replace(/^\s*\/\/.*$/gm, '')
  const loads = [...source.matchAll(/\b(?:require|import)\b\s*\(?\s*(['"`]?)([^'"`)]*)\1/g)].map(([, , name]) => name)
  assert.deepEqual(loads, ['fs', 'net'])
  assert.ok(loads.every(name => builtinModules.includes(name)))
  assert.doesNotMatch(source, /\?\.|\?\?|\bcatch\s*\{|\basync\b|\bawait\b|\.\.\.|\*\*|\d_\d|\|\|=|&&=/)
})

test('launcher: knocking beside it changes nothing for it', async t => {
  const { dir, start } = door(t)
  await start()
  const launcher = launchAt(t, dir)
  launcher.child.stdin.write('hello\n')
  await new Promise(resolve => launcher.child.stdout.once('data', resolve))
  const other = knock(t, dir)
  other.client.write(password(dir).replace(/"\w{64}"/, '"no"'))
  await other.closed
  launcher.child.stdin.write('again\n')
  const [chunk] = await new Promise(resolve => launcher.child.stdout.once('data', (...args) => resolve(args)))
  assert.equal(String(chunk), 'again\n')
})
