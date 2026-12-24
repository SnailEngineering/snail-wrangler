const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const { connect } = require('./support/mcp')

// The real server in a process of its own. Every sandbox it makes is in this
// file's temp folder.
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-headless-test-')))
const HEADLESS = path.join(__dirname, '../src/agent/headless.js')
const MARK = 'MARKER-7f3a9c'
const env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp, TMDB_API_KEY: MARK }
const sandboxes = () => fs.readdirSync(temp).filter(name => name.startsWith('sw-headless-'))
test.after(() => fs.rmSync(temp, { recursive: true, force: true }))

const start = (t, ...args) => run(t, [], ['--offline', ...args])

function run(t, before, args) {
  const child = spawn(process.execPath, [...before, HEADLESS, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL'))
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk })
  const ended = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })))
  return { ...connect({ send: child.stdin, receive: child.stdout }), child, ended, errors: () => errors }
}

// Scanned here, by a script, since there is no tool for that yet: two books, and
// a scan that was cut off. Answers the sandbox it was done in.
function scanned() {
  const script = `
    const fs = require('fs'), path = require('path')
    const src = ${JSON.stringify(path.join(__dirname, '../src'))}
    const { openSandbox } = require(src + '/agent/sandbox')
    const { createSandboxMoves } = require(src + '/agent/sandbox-moves')
    const { createOperations, createEvents } = require(src + '/main/operations')
    const { createDiskWork } = require(src + '/main/disk-work')
    const cacheRepo = require(src + '/main/db/repo/cache')
    const scansRepo = require(src + '/main/db/repo/scans')
    require(src + '/main/http').setOffline(true)
    const sandbox = openSandbox({ keep: true })
    const events = createEvents()
    const operations = createOperations({ db: sandbox.db, work: createDiskWork(), host: {}, events })
    const cache = cacheRepo.forProvider(sandbox.db, 'audnexus')
    for (const [asin, title] of [['B000000001', 'One'], ['B000000002', 'Two']]) {
      cache.setById(asin, { metadata: { asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null } })
      const dir = path.join(sandbox.libraries, 'shelf', 'Books', title + ' [' + asin + ']')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'a.m4b'), title)
    }
    const { library } = createSandboxMoves(operations, sandbox).addLibrary({ mediaType: 'audiobooks', folder: 'shelf', name: 'Books' })
    events.on(channel => {
      if (channel !== 'metadata:done') return
      const { scanId } = operations.getScan(library.id)
      scansRepo.update(sandbox.db, scanId, { status: 'enriching' })
      sandbox.close()
      console.log(sandbox.dir)
    })
    operations.scanLibrary(library.id)`
  return execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }).trim()
}

test('headless: an agent makes a library in a new sandbox, which is gone when it leaves', async t => {
  const server = start(t)
  const { instructions } = await server.open()
  assert.match(instructions, /This is a sandbox/)
  const { result: { tools } } = await server.request('tools/list')
  const create = tools.find(tool => tool.name === 'create_library')
  assert.equal(create.inputSchema.additionalProperties, false)
  assert.deepEqual(Object.keys(create.inputSchema.properties.options.properties), ['region', 'foldFlatFiles'], 'no credential among them')

  const { libraries, libraries_folder: folder } = await server.ask('list_libraries')
  assert.deepEqual(libraries, [])
  assert.deepEqual(sandboxes().map(name => path.join(temp, name, 'libraries')), [folder])
  fs.mkdirSync(path.join(folder, 'films'))

  const films = { media_type: 'movies', folder: 'films' }
  const made = await server.ask('create_library', { ...films, name: 'Films', options: { foldFlatFiles: true } })
  assert.deepEqual(made, { library_id: 1, name: 'Films', media_type: 'movies', root_path: path.join(folder, 'films'), created: true })
  assert.equal((await server.ask('create_library', films)).created, false)
  assert.deepEqual((await server.ask('list_libraries')).libraries.map(l => [l.id, l.state, l.credential_missing]), [[1, 'never_scanned', false]])

  const outside = fs.mkdtempSync(path.join(temp, 'outside-'))
  for (const [args, why] of [
    [{ ...films, folder: outside }, /outside the sandbox/],
    [{ ...films, folder: '../profile' }, /outside the sandbox/],
    [{ ...films, folder: 'nowhere' }, /doesn't exist/],
    [{ ...films, media_type: 'books' }, /media_type/],
    [{ ...films, media_type: 'music', options: { foldFlatFiles: true } }, /no such option/],
    [{ ...films, options: { tmdbApiKey: MARK } }, /options/],
    [{ ...films, options: { region: 'us' } }, /no such option/],
    [{ ...films, options: { anything: 'x' } }, /options/],
    [{ ...films, options: { foldFlatFiles: 'yes' } }, /foldFlatFiles/],
  ]) {
    const result = await server.call('create_library', args)
    assert.equal(result.isError, true, JSON.stringify(args))
    assert.match(result.content[0].text, why)
  }

  server.child.stdin.end()
  assert.deepEqual(await server.ended, { code: 0, signal: null })
  assert.deepEqual(sandboxes(), [])
  assert.equal(server.unread(), '', 'nothing but whole messages on stdout')
  assert.ok(server.lines.every(line => JSON.parse(line).jsonrpc === '2.0'))
  assert.ok(!server.lines.join('').includes(MARK) && !server.errors().includes(MARK))
})

test('headless: a sandbox from before is opened again, with a scan that was cut off settled', async t => {
  const dir = scanned()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const server = start(t, '--dir', dir)
  await server.open()
  const { libraries: [library] } = await server.ask('list_libraries')
  assert.equal(library.scanning, false)
  assert.notEqual(library.state, 'scanning', 'which it says until the scan is settled')
  assert.equal((await server.ask('scan_summary', { library_id: library.id })).status, 'stopped')
  const { items } = await server.ask('find_items', { library_id: library.id, fixable_only: true })
  assert.deepEqual(items.map(item => item.proposed_path), ['One [B000000001]', 'Two [B000000002]'].map(name => path.join('Ann Author', name)))
  assert.equal((await server.ask('explain_item', { item: items[0].item })).standing, 'fixable')
  assert.equal((await server.ask('list_duplicates', { library_id: library.id })).total, 0)
  assert.equal((await server.ask('list_skipped', { library_id: library.id })).total, 0)
  server.child.stdin.end()
  assert.equal((await server.ended).code, 0)
  assert.ok(fs.existsSync(dir), 'it was not this run that made it')
})

test('headless: a new sandbox is kept when asked, and goes when the process is told to stop', async t => {
  const kept = start(t, '--keep')
  await kept.open()
  kept.child.stdin.end()
  await kept.ended
  assert.equal(sandboxes().length, 1)
  fs.rmSync(path.join(temp, sandboxes()[0]), { recursive: true })

  // Windows ends a process outright, and nothing in it gets to tidy up.
  if (process.platform === 'win32') return
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT']) {
    const stopped = start(t)
    await stopped.open()
    stopped.child.kill(signal)
    assert.equal((await stopped.ended).code, 128 + os.constants.signals[signal])
    assert.deepEqual(sandboxes(), [], signal)
  }
})

test('headless: what it cannot start on it says on stderr', async t => {
  for (const [args, why] of [[['--dir', temp], /cannot be used as a sandbox/], [['--nonsense'], /Usage/]]) {
    const server = start(t, ...args)
    assert.notEqual((await server.ended).code, 0)
    assert.match(server.errors(), why)
    assert.deepEqual([server.lines, server.unread()], [[], ''])
  }
})

test('headless: offline it asks nobody, and it says which it is', async t => {
  // Asks as a provider's client would once the server is up, with nothing behind
  // `https.get`, so that the answer is not the network's either way.
  const probe = path.join(temp, 'probe.js')
  fs.writeFileSync(probe, `
    require('https').get = () => { throw new Error('asked') }
    const { getJson } = require(${JSON.stringify(path.join(__dirname, '../src/main/http.js'))})
    setTimeout(() => getJson('https://provider.test/x').then(r => r.error, e => e.message).then(said => console.error('probe: ' + said)), 200)`)
  for (const [args, says, probed] of [[['--offline'], /^offline/, 'offline'], [[], /^online/, 'asked']]) {
    const server = run(t, ['--require', probe], args)
    await server.open()
    while (!server.errors().includes('probe:')) await new Promise(resolve => setTimeout(resolve, 20))
    assert.match(server.errors(), says)
    assert.match(server.errors(), new RegExp(`probe: ${probed}$`, 'm'))
    server.child.stdin.end()
    await server.ended
  }
})

test('headless: it ends when its client has gone, with answers nobody read', async t => {
  const server = start(t)
  await server.open()
  server.child.stdout.pause()
  server.child.stdout.removeAllListeners('data')
  // Far more than a pipe holds.
  for (let id = 100; id < 600; id++) server.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' })}\n`)
  await new Promise(resolve => setTimeout(resolve, 500))
  server.child.stdin.end()
  const code = new Promise(resolve => server.child.on('exit', resolve))
  const late = new Promise(resolve => setTimeout(resolve, 10000, 'still running').unref())
  assert.equal(await Promise.race([code, late]), 0)
  assert.deepEqual(sandboxes(), [])
  server.child.stdout.destroy()
})
