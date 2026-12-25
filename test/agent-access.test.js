const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const { execFileSync, spawn } = require('node:child_process')
const { createOperations, createEvents } = require('../src/main/operations')
const { operationsForAgents } = require('../src/main/operations/agent')
const { createAgentAccess } = require('../src/main/agent-access')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
const { setOffline } = require('../src/main/http')
const mediaTypes = require('../src/main/media')
const session = require('../src/main/session')
const cacheRepo = require('../src/main/db/repo/cache')
const { AGENT_OPERATIONS } = require('../src/agent/server')
const { connect } = require('./support/mcp')
const { folder, fileIn, told, until, password } = require('./support/door')

setOffline(true)
const LAUNCHER = path.join(__dirname, '../src/agent/launcher.js')
const WINDOWS = process.platform === 'win32'

const book = (asin, title) => ({ asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus' })
const film = { tmdbId: '1', imdbId: null, title: 'SECRETFILM', originalTitle: 'SECRETFILM', year: '2001', directors: [], coverUrl: null, source: 'tmdb' }
const show = { showId: '1', showName: 'SECRETSHOW', originalName: null, showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 1 }] }

// The app without its window: a book library, and one each of films and television,
// all scanned.
async function app(t) {
  const dir = folder()
  const db = open(path.join(dir, 'a.db'))
  t.after(() => { if (db.isOpen) db.close() })
  const events = createEvents()
  const copied = []
  const operations = createOperations({ db, work: createDiskWork(), host: {}, events })
  const cache = provider => cacheRepo.forProvider(db, provider)
  cache('audnexus').setById('B000000001', { metadata: book('B000000001', 'One') })
  cache('audnexus').setById('B000000002', { metadata: book('B000000002', 'Two') })
  cache('tmdb').setBySearch('SECRETFILM', '2001', { metadata: film, matchScore: 1 })
  cache('tmdb-tv').setBySearch('SECRETSHOW', null, { metadata: show, matchScore: 1 })
  cache('tmdb-tv').setById('1:s1', { metadata: { episodes: [{ episode: 1, title: 'Pilot', airDate: null }] } })
  async function add(mediaType, name, files, options) {
    const root = path.join(folder(), name)
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), file)
    }
    const { library } = operations.addLibrary({ mediaType, rootPath: root, name, options })
    await operations.scanLibrary(library.id)
    await until(() => !operations.scanState(library.id).lookingUp, 'the lookups')
    return library
  }
  const films = await add('movies', 'SECRETFILMS', ['SECRETFILM.2001.720p/a.mkv', 'copies/SECRETFILM.2001.1080p/a.mkv'], { tmdbApiKey: 'none' })
  const books = await add('audiobooks', 'Books', ['Books/One [B000000001]/a.m4b', 'Books/Two [B000000002]/a.m4b'])
  const shows = await add('tv', 'SECRETSHOWS', ['SECRETSHOW/S01E01.mkv'], { tmdbApiKey: 'none' })
  const access = createAgentAccess({ db, operations, events, dir, host: { copyText: text => copied.push(text) } })
  t.after(() => access.stop())
  return { dir, db, events, operations, access, copied, films, books, shows }
}

// An agent, by the launcher in a process of its own.
async function agent(t, dir) {
  const child = spawn(process.execPath, [LAUNCHER, '--endpoint', fileIn(dir)], { stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL'))
  let said = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { said += chunk })
  child.stdin.on('error', () => {})
  const ended = new Promise(resolve => child.on('close', code => resolve({ code, said })))
  const client = connect({ send: child.stdin, receive: child.stdout })
  return { ...client, ended, opened: await client.open() }
}

// --- the switch ---------------------------------------------------------------

test('access: until it is turned on there is no socket, no file, and nothing of it is loaded', () => {
  const dir = folder()
  const script = `
    const Module = require('module'), net = require('net'), fs = require('fs'), path = require('path')
    const load = Module._load
    const handlers = new Map()
    Module._load = function (request, ...rest) {
      return request === 'electron' ? { ipcMain: { handle: (c, fn) => handlers.set(c, fn) } } : load.call(this, request, ...rest)
    }
    net.Server.prototype.listen = () => { throw new Error('it listened') }
    const { registerHandlers } = require(${JSON.stringify(path.join(__dirname, '../src/main/ipc.js'))})
    const { open } = require(${JSON.stringify(path.join(__dirname, '../src/main/db'))})
    const db = open(':memory:')
    const { agentAccess } = registerHandlers(() => null, db, { agents: { dir: ${JSON.stringify(dir)}, packaged: false } })
    agentAccess.resume().then(() => {
      const { on, running, connected, error } = handlers.get('agent:status')()
      agentAccess.stop()
      const loaded = Object.keys(require.cache).filter(f => /modelcontextprotocol|agent.(server|listener|protocol)/.test(f))
      console.log(JSON.stringify([on, running, connected, error, loaded, fs.readdirSync(${JSON.stringify(dir)})]))
    })`
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' })), [false, false, 0, null, [], []])
})

test('access: on, an agent gets in; off, it is cut off and nothing is left; and on again', async t => {
  const { dir, db, access, operations } = await app(t)
  assert.deepEqual([access.status().on, fs.existsSync(fileIn(dir))], [false, false])
  for (let round = 0; round < 2; round++) {
    const now = await access.set(true)
    assert.deepEqual([now.on, now.running, now.connected, now.error], [true, true, 0, null])
    const { socket } = told(dir)
    const one = await agent(t, dir)
    assert.equal(access.status().connected, 1)
    assert.deepEqual((await one.ask('list_libraries')).libraries.map(l => l.name), ['Books'])

    const off = await access.set(false)
    assert.deepEqual([off.on, off.running, off.connected, off.error], [false, false, 0, null])
    assert.deepEqual([fs.existsSync(fileIn(dir)), WINDOWS || fs.existsSync(socket)], [false, WINDOWS])
    const { code, said } = await one.ended
    assert.equal(code, 1)
    assert.match(said, /agent access was turned off/)
  }
  assert.ok(!('agent_access' in operations.getSettings()))
  session.saveGlobalSettings(db, { agent_access: true })
  assert.equal(access.status().on, false, 'and it is not one of the settings the window saves')
})

test('access: it is as it was left when the app starts again', async t => {
  const { dir, db, operations, events, access } = await app(t)
  await access.set(true)
  access.stop()
  assert.equal(access.status().on, true, 'quitting is not turning it off')
  assert.ok(!fs.existsSync(fileIn(dir)))
  const again = () => createAgentAccess({ db, operations, events, dir, host: {} })
  const next = again()
  t.after(() => next.stop())
  await next.resume()
  assert.equal(next.status().running, true)
  await next.set(false)
  const last = again()
  await last.resume()
  assert.deepEqual([last.status().on, last.status().running, fs.existsSync(fileIn(dir))], [false, false, false])
})

test('access: the switch used again and again, waiting for nothing, ends as it was last put', async t => {
  const { dir, access } = await app(t)
  for (const last of [true, false]) {
    await Promise.all([true, false, true, true, false, last].map(on => access.set(on)))
    assert.deepEqual([access.status().on, access.status().running, fs.existsSync(fileIn(dir))], [last, last, last])
  }
  // Quitting while it starts.
  const starting = access.set(true)
  access.stop()
  await starting
  assert.deepEqual([access.status().running, access.status().error, fs.existsSync(fileIn(dir))], [false, null, false])
})

test('access: one that cannot start says why, stays on, and can be tried again', async t => {
  const { db, operations, events } = await app(t)
  const logged = t.mock.method(console, 'error', () => {})
  const dir = path.join(folder(), 'data')
  fs.writeFileSync(dir, 'a file where the folder should be')
  const access = createAgentAccess({ db, operations, events, dir, host: {} })
  t.after(() => access.stop())
  const failed = await access.set(true)
  assert.deepEqual([failed.on, failed.running], [true, false])
  assert.ok(failed.error)
  await access.resume()
  assert.ok(access.status().error, 'nor does it stop the app from starting')
  assert.ok(logged.mock.callCount() > 0)
  fs.rmSync(dir)
  const now = await access.set(true)
  assert.deepEqual([now.running, now.error], [true, null])
  // And one that is turned off instead has nothing left to complain about.
  assert.equal((await access.set(false)).error, null)
})

test('access: what is copied is the setup and nothing a page chooses', async t => {
  const { access, copied } = await app(t)
  const { setup } = access.status()
  assert.ok(access.copySetup('command') && access.copySetup('json') && access.copySetup({ text: 'rm -rf' }))
  assert.deepEqual(copied, [setup.command, setup.json, setup.command])
})

test('access: the switch is on or off, and anything else is refused', async t => {
  const { access } = await app(t)
  for (const last of [false, true]) {
    await access.set(last)
    for (const odd of ['yes', 1, null, undefined, {}]) await assert.rejects(access.set(odd), /either on or off/)
    assert.deepEqual([access.status().on, access.status().running], [last, last])
  }
})

test('access: what the window is told has no key to the door in it', async t => {
  const { dir, access } = await app(t)
  for (const now of [access.status(), await access.set(true), access.status()]) {
    assert.deepEqual(Object.keys(now).sort(), ['connected', 'error', 'on', 'running', 'setup'])
    assert.deepEqual(Object.keys(now.setup).sort(), ['command', 'json', 'needsNode'])
    if (now.on) for (const secret of [told(dir).token, told(dir).socket]) assert.ok(!JSON.stringify(now).includes(secret))
  }
})

test('access: a packaged app gives itself as what to start, and a clone node', async t => {
  const { db, operations, events, dir } = await app(t)
  const launcher = packaged => JSON.parse(createAgentAccess({ db, operations, events, dir, host: {}, packaged }).status().setup.json).mcpServers['snail-wrangler']
  assert.deepEqual([launcher(true).command, launcher(true).env], [process.execPath, { ELECTRON_RUN_AS_NODE: '1' }])
  assert.deepEqual([launcher(false).command, launcher(false).env], ['node', undefined])
})

test('access: one that could not start after it was turned off again has nothing to say', async t => {
  const { access } = await app(t)
  const logged = t.mock.method(console, 'error', () => {})
  let fail
  const begun = new Promise((_, reject) => { fail = reject })
  const stub = t.mock.method(require('../src/agent/listener'), 'createListener', () => ({ start: () => begun, stop: () => {}, connected: () => 0 }))
  const starting = access.set(true)
  await access.set(false)
  stub.mock.restore()
  assert.equal((await access.set(true)).running, true)
  fail(new Error('too late'))
  await starting
  assert.deepEqual([access.status().running, access.status().error, logged.mock.callCount()], [true, null, 0])
})

test('access: once it is off, neither the operations nor the events are still handed on', async t => {
  const { access, events, books } = await app(t)
  let given
  const made = require('../src/agent/server')
  const { createAgentServer } = made
  t.mock.method(made, 'createAgentServer', options => { given = options; return createAgentServer(options) })
  let listening = 0
  const { on } = events
  t.mock.method(events, 'on', listener => { listening++; const stop = on(listener); return () => { listening--; stop() } })
  await access.set(true)
  assert.equal(given.operations.listLibraries().length, 1)
  assert.equal(listening, 1)
  await access.set(false)
  assert.throws(() => given.operations.scanLibrary(books.id), /has been turned off/)
  assert.equal(listening, 0)
})

// --- what is not there ----------------------------------------------------------

test('hidden: it is films and television, or the words beside the switch are wrong', () => {
  assert.deepEqual(mediaTypes.list().filter(type => type.notForAgents).map(type => type.id).sort(), ['movies', 'tv'])
  const words = fs.readFileSync(path.join(__dirname, '../src/renderer/components/AgentAccess.jsx'), 'utf8').replace(/\s+/g, ' ')
  assert.match(words, /can read your audiobook and music libraries/)
  assert.match(words, /Film and television libraries are not shown to them/)
})

test('hidden: an agent is told nothing of a library it may not have, whatever way it asks', async t => {
  const { dir, db, access, operations, films, shows, books, events } = await app(t)
  await access.set(true)
  const one = await agent(t, dir)

  // What it would be called by, if it were there: these are right, and still no good.
  const { referenceTo, cursorAt } = require('../src/agent/refs')
  const named = library => {
    const scan = operations.getScan(library.id)
    const [item] = operations.getPage(scan.scanId, { filter: 'all' }).items
    return { id: library.id, item: referenceTo(scan, item), cursor: cursorAt(scan, item.relativePath) }
  }
  // The same shapes, of a library, a scan and an item there never were.
  const nobody = { id: 999, item: '999-999-0123456789ab', cursor: '999-0123456789ab' }
  const calls = ({ id, item, cursor }) => [
    ...['scan_summary', 'find_items', 'list_duplicates', 'list_skipped', 'start_scan', 'scan_progress'].map(name => [name, { library_id: id }]),
    ['start_scan', { library_id: id, folder: 'SECRETSHOW' }],
    ['find_items', { library_id: id, filter: 'nonsense' }],
    ['find_items', { library_id: id, cursor: item }],
    ['find_items', { library_id: books.id, cursor: item }],
    ['list_duplicates', { library_id: books.id, cursor }],
    ['list_skipped', { library_id: books.id, cursor }],
    ['search_provider', { library_id: id, title: 'x' }],
    ['explain_item', { item }],
    ['preview_correction', { item, fields: { title: 'x' } }],
    ['preview_correction', { item, provider_id: '1' }],
    ['find_items', { library_id: id, suggested: 'dismissed' }],
    ...['approve', 'keep_copy', 'rematch'].flatMap(kind => [['suggest', { item, kind, reason: 'x' }], ['withdraw_suggestion', { item, kind }]]),
    ['suggest', { item, kind: 'rematch', reason: 'x', fields: { title: 'x' } }],
    ['suggest', { item, kind: 'rematch', reason: 'x', provider_id: '1' }],
  ]
  const { result: { tools } } = await one.request('tools/list')
  const asked = new Set(['list_libraries', ...calls(nobody).map(([name]) => name)])
  assert.deepEqual(tools.map(tool => tool.name).filter(name => !asked.has(name)), [], 'a tool this does not ask')

  const scans = () => [films, shows].map(({ id }) => operations.getScan(id))
  const before = scans()
  // Something is suggested of each, by whoever could, and stays as it is.
  for (const { id } of [films, shows]) {
    const { scanId } = operations.getScan(id)
    operations.suggest({ scanId, itemPath: operations.getPage(scanId, { filter: 'all' }).items[0].path, kind: 'rematch', reason: 'SECRETREASON', fields: { title: 'SECRETTITLE' } })
  }
  const suggested = () => db.prepare('SELECT * FROM suggestion ORDER BY id').all().map(row => ({ ...row }))
  const theirSuggestions = suggested()
  for (const hidden of [films, shows]) {
    const theirs = calls(named(hidden))
    for (const [n, [name, args]] of calls(nobody).entries()) {
      const answer = await one.call(name, theirs[n][1])
      assert.ok(answer.isError, `${name} ${JSON.stringify(theirs[n][1])}`)
      assert.deepEqual(answer, await one.call(name, args), `${name}: not what is said where there is none`)
    }
  }
  assert.deepEqual(scans(), before)
  assert.equal(theirSuggestions.length, 2)
  assert.deepEqual(suggested(), theirSuggestions)

  // While the owner scans one, and afterwards.
  const heard = []
  events.on((channel, data) => heard.push([channel, data.libraryId]))
  const scan = operations.scanLibrary(films.id)
  const { libraries, total } = await one.ask('list_libraries')
  assert.deepEqual([libraries.map(l => l.id), total], [[books.id], 1])
  await scan
  await until(() => !operations.scanState(films.id).lookingUp)
  assert.ok(heard.some(([channel, id]) => channel === 'metadata:done' && id === films.id))
  await one.ask('start_scan', { library_id: books.id })
  await until(async () => (await one.ask('scan_progress', { library_id: books.id })).phase === 'done')
  for (const name of ['scan_summary', 'find_items', 'list_duplicates', 'list_skipped']) await one.ask(name, { library_id: books.id })

  assert.doesNotMatch(one.lines.join('\n'), /SECRET/)
  // Nor a field that only one of those types has, or a kind that is said to be here.
  for (const name of ['preview_correction', 'suggest']) {
    const fields = Object.keys(tools.find(tool => tool.name === name).inputSchema.properties.fields.properties)
    assert.ok(fields.includes('asin') && !fields.some(field => /imdb|show|season|episode/i.test(field)), String(fields))
  }
  assert.match(one.opened.instructions, /The kinds you can work on here are: Audiobooks, Music\. /)
  assert.match(one.opened.instructions, /other kinds\. They are never shown to an agent/)
})

test('hidden: each operation keeps to itself what it is asked of such a library', async t => {
  const { db, operations, events, films, books } = await app(t)
  const seen = operationsForAgents({ db, operations, events })
  assert.deepEqual(Object.keys(seen.operations).sort(), [...AGENT_OPERATIONS].sort())
  const { scanId } = operations.getScan(films.id)
  const [item] = operations.getPage(scanId, { filter: 'all' }).items
  const ways = ({ id, scan, row, itemPath }) => ({
    getMediaType: [id], getScan: [id], scanState: [id], getFilters: [id], scanLibrary: [id], scanFolder: [id, item.path],
    searchMetadata: [{ libraryId: id, title: 'x' }], fetchMetadataById: [{ libraryId: id, id: '1' }], heldRecord: [{ libraryId: id, id: '1' }],
    getItem: [scan, row], getCounts: [scan], getTallies: [scan], getPage: [scan, {}], getDuplicates: [scan],
    previewCorrection: [{ scanId: scan, itemPath, fields: { title: 'x' } }],
    suggest: [{ scanId: scan, itemPath, kind: 'approve', reason: 'x' }], withdraw: [{ scanId: scan, itemPath, kind: 'approve' }],
  })
  const outcome = (name, args) => { try { return seen.operations[name](...args) } catch (err) { return err.message } }
  const theirs = ways({ id: films.id, scan: scanId, row: item.id, itemPath: item.path })
  // Nor do the ones that stand for whichever library is open in the window.
  operations.setActiveLibrary(films.id)
  for (const none of [999, null, undefined, String(films.id), NaN]) {
    const nobody = ways({ id: none, scan: none, row: item.id, itemPath: item.path })
    for (const name of Object.keys(theirs)) assert.deepEqual(outcome(name, theirs[name]), outcome(name, nobody[name]), name)
  }
  assert.deepEqual([...Object.keys(theirs), 'getLibraryCards', 'getMediaTypes', 'listLibraries'].sort(), Object.keys(seen.operations).sort())
  assert.deepEqual(['listLibraries', 'getLibraryCards'].map(name => seen.operations[name]().map(l => l.id)), [[books.id], [books.id]])
  assert.deepEqual(seen.operations.getMediaTypes().map(type => type.id), mediaTypes.list().filter(type => !type.notForAgents).map(type => type.id))

  const heard = []
  const stop = seen.events.on((channel, data) => heard.push(data))
  events.emit('scan:progress', { libraryId: films.id })
  events.emit('execute:progress', { from: '/somewhere/SECRETFILM' })
  events.emit('scan:progress', { libraryId: books.id })
  seen.close()
  events.emit('scan:progress', { libraryId: books.id })
  stop()
  assert.deepEqual(heard, [{ libraryId: books.id }])
  for (const name of Object.keys(seen.operations)) assert.throws(() => seen.operations[name](books.id), /has been turned off/, name)
})

test('hidden: a library removed while an agent\'s scan of it ran does not keep others from being scanned', async t => {
  const { dir, access, operations, books } = await app(t)
  await access.set(true)
  const one = await agent(t, dir)
  await one.ask('start_scan', { library_id: books.id })
  operations.removeLibrary(books.id)
  const root = folder()
  fs.mkdirSync(path.join(root, 'Books', 'One [B000000001]'), { recursive: true })
  fs.writeFileSync(path.join(root, 'Books', 'One [B000000001]', 'a.m4b'), 'one')
  operations.addLibrary({ mediaType: 'music', rootPath: folder(), name: 'Another' })
  const { library } = operations.addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Next' })
  assert.equal((await one.ask('start_scan', { library_id: library.id })).started, true)
  await until(async () => (await one.ask('scan_progress', { library_id: library.id })).phase === 'done')
})

test('hidden: so is a library of a type this version does not know', async t => {
  const { dir, db, access, operations, books } = await app(t)
  const { library } = operations.addLibrary({ mediaType: 'music', rootPath: folder(), name: 'SECRETCOMICS' })
  db.prepare("UPDATE library SET media_type = 'comics' WHERE id = ?").run(library.id)
  await access.set(true)
  const one = await agent(t, dir)
  assert.deepEqual((await one.ask('list_libraries')).libraries.map(l => l.id), [books.id])
  assert.deepEqual(await one.call('scan_summary', { library_id: library.id }), await one.call('scan_summary', { library_id: 999 }))
})

test('hidden: a library that shares its folder with a hidden one tells nothing of what it left out there', async t => {
  const { dir, access, operations, films } = await app(t)
  await access.set(true)
  const one = await agent(t, dir)
  const put = (root, file) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), file)
  }
  const music = async root => {
    const { library } = operations.addLibrary({ mediaType: 'music', rootPath: root, name: 'Music' })
    await operations.scanLibrary(library.id)
    await until(() => !operations.scanState(library.id).lookingUp)
    const { skipped, total } = await one.ask('list_skipped', { library_id: library.id })
    assert.equal((await one.ask('scan_summary', { library_id: library.id })).skipped, total)
    return { all: operations.getScan(library.id).skipped.length, told: skipped.map(row => row.path.replace(/\\/g, '/')) }
  }
  const deep = name => `${name}/a/b/c/d/e/f/x.txt`

  put(films.rootPath, deep('SECRETSHARED'))
  const shared = await music(films.rootPath)
  assert.ok(shared.all > 0)
  assert.deepEqual(shared.told, [])

  const root = folder()
  put(root, deep('Ours'))
  put(root, deep('Films/SECRETINSIDE'))
  put(root, deep('Films too'))
  operations.addLibrary({ mediaType: 'movies', rootPath: path.join(root, 'Films'), name: 'Inside', options: { tmdbApiKey: 'none' } })
  const around = await music(root)
  assert.equal(around.all, 3)
  assert.deepEqual(around.told.map(p => p.split('/')[0]), ['Films too', 'Ours'])

  // The same place by two names: the hidden library's is a link, and then the other's.
  const link = (to, at) => { fs.symlinkSync(to, at, 'junction'); return at }
  const real = folder()
  put(real, deep('Ours'))
  put(real, deep('Films/SECRETLINKED'))
  const way = link(real, path.join(folder(), 'way'))
  operations.addLibrary({ mediaType: 'movies', rootPath: path.join(way, 'Films'), name: 'Linked', options: { tmdbApiKey: 'none' } })
  const direct = await music(real)
  assert.equal(direct.all, 2)
  assert.deepEqual(direct.told.map(p => p.split('/')[0]), ['Ours'])

  const other = folder()
  put(other, deep('Ours'))
  put(other, deep('Films/SECRETBEHIND'))
  operations.addLibrary({ mediaType: 'movies', rootPath: path.join(other, 'Films'), name: 'Behind', options: { tmdbApiKey: 'none' } })
  const through = await music(link(other, path.join(folder(), 'way')))
  assert.equal(through.all, 2)
  assert.deepEqual(through.told.map(p => p.split('/')[0]), ['Ours'])
  assert.doesNotMatch(one.lines.join('\n'), /SECRET/)
})

// --- what is still under way ------------------------------------------------------

test('cut off: calls under way begin nothing more, and come to a closed database without a word', async t => {
  const { dir, db, access, operations, books } = await app(t)
  await access.set(true)
  const one = await agent(t, dir)
  const [item] = (await one.ask('find_items', { library_id: books.id })).items
  const type = mediaTypes.get('audiobooks')
  let answer
  const gate = new Promise(resolve => { answer = resolve })
  let asked = 0
  t.mock.method(type, 'fetchById', async () => { asked++; await gate; return { metadata: book('B000000002', 'Two') } })
  const scans = t.mock.method(operations, 'scanLibrary')
  const logged = t.mock.method(console, 'error', () => {})
  const unhandled = []
  const note = err => unhandled.push(err)
  process.on('unhandledRejection', note)
  t.after(() => process.off('unhandledRejection', note))

  one.call('preview_correction', { item: item.item, provider_id: 'B000000002' })
  await until(() => asked === 1, 'the lookup')
  // Handed in together with the end of it, as a client in full swing would.
  for (let i = 0; i < 20; i++) one.call(i % 2 ? 'start_scan' : 'list_libraries', { ...(i % 2 ? { library_id: books.id } : {}) })
  access.stop()
  db.close()
  answer()
  assert.equal((await one.ended).code, 1)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(scans.mock.callCount(), 0)
  assert.deepEqual([unhandled, logged.mock.calls.map(call => call.arguments)], [[], []])
})

test('cut off: nobody who had the last token gets in after it is on again', async t => {
  const { dir, access } = await app(t)
  await access.set(true)
  const old = password(dir)
  await access.set(false)
  await access.set(true)
  const client = net.connect(told(dir).socket)
  client.on('error', () => {})
  client.write(old)
  let heard = ''
  client.on('data', chunk => { heard += chunk })
  await new Promise(resolve => client.on('close', resolve))
  assert.deepEqual([heard, access.status().connected], ['', 0])
})
