const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { PassThrough } = require('node:stream')
const { createOperations, createEvents } = require('../src/main/operations')
const { operationsForAgents } = require('../src/main/operations/agent')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
const mediaTypes = require('../src/main/media')
const { setOffline } = require('../src/main/http')
const cacheRepo = require('../src/main/db/repo/cache')
const itemsRepo = require('../src/main/db/repo/items')
const { createAgentServer, AGENT_OPERATIONS } = require('../src/agent/server')
const { NONE } = require('../src/agent/limits')
const { connect } = require('./support/mcp')
const { withProvider } = require('./support/providers')
const { reach } = require('./support/reach')
const { id3 } = require('./support/scanned')

// What an agent connected to the app can do to the owner's files and decisions:
// nothing. This is what holds it to that, so it is written to fail when something is
// added and nobody has thought about it here. If it has just failed for you, the
// question is whether an agent may do that to a real library, and not how to have it
// pass.

const SRC = path.join(__dirname, '../src')

// --- what it is given --------------------------------------------------------

const MAY = [
  'fetchMetadataById', 'getCounts', 'getDuplicates', 'getFilters', 'getItem', 'getLibraryCards', 'getMediaType', 'getMediaTypes',
  'getPage', 'getScan', 'getTallies', 'heldRecord', 'listLibraries', 'previewCorrection', 'scanFolder', 'scanLibrary', 'scanState', 'searchMetadata',
  'suggest', 'withdraw',
]
// Everything else there is, by what is wrong with it. An operation that is new is in
// neither list, and has to be put in one.
const MAY_NOT = {
  'moves files, or reads the log of it': ['planExtras', 'executeProposals', 'undoBatch', 'planUndo', 'listHistory', 'checkAllInterrupted'],
  'deletes files, or looks for ones to': ['findClutter', 'stopFindingClutter', 'deleteClutter'],
  'reads every file there is, for the owner to look over': ['getArtReport', 'startArtReport', 'stopArtReport'],
  'approves': ['approveItem', 'approveMatching', 'getApproved', 'getActionCounts'],
  'edits, sets aside or keeps a copy': ['rebuildProposal', 'ignoreItem', 'keepCopy'],
  'stops, discards or clears': ['cancelScan', 'clearScan', 'clearCache', 'clearProviderCache', 'compactDatabase', 'dismissInterrupted'],
  'adds, removes or sets up a library': ['addLibrary', 'updateLibrary', 'removeLibrary', 'setActiveLibrary', 'checkRoot', 'inspectRoot', 'previewLayout'],
  'settings, credentials, or a window\'s own': ['getSettings', 'saveSettings', 'getSharedCredentials', 'forgetSharedCredential', 'saveSharedCredential', 'getStorage', 'showDatabase', 'getActiveLibrary', 'getCacheStats', 'openFolderDialog', 'getOpenSuggestions'],
  'takes a provider\'s record from whoever asks': ['previewProposal'],
  'writes a file': ['exportPlan'],
  'decides about a suggestion': ['acceptSuggestion', 'dismissSuggestion', 'dismissSuggestions'],
}

test('reach: every operation is one an agent may have, or one it may not', () => {
  const db = open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-reach-db-')), 'a.db'))
  const all = Object.keys(createOperations({ db, work: createDiskWork(), host: {} }))
  db.close()
  assert.deepEqual([...MAY, ...Object.values(MAY_NOT).flat()].sort(), all.sort(), 'an operation is new, gone, or in both lists')
  assert.deepEqual([...AGENT_OPERATIONS].sort(), MAY)
  assert.throws(() => AGENT_OPERATIONS.push('executeProposals'), TypeError)
})

// --- what can be loaded ------------------------------------------------------

const SANDBOX = ['agent/headless.js', 'agent/sandbox-moves.js', 'agent/sandbox.js', 'agent/tools/sandbox.js']

test('reach: neither the app nor the server it will load can load the sandbox', () => {
  for (const file of SANDBOX) assert.ok(fs.existsSync(path.join(SRC, file)), `${file} is somewhere else now, and this test does not see it`)
  for (const entry of ['main/index.js', 'preload/preload.js', 'agent/server.js']) {
    const files = reach(path.join(SRC, entry))
    assert.deepEqual(files.filter(file => SANDBOX.includes(file)), [], entry)
    // One of its own by another name would have to be told of the sandbox somehow.
    assert.deepEqual(files.filter(file => /sandbox/i.test(path.basename(file))), [], entry)
  }
  assert.ok(reach(path.join(SRC, 'main/index.js')).includes('main/operations/moves.js'), 'it does follow what is loaded')
  assert.ok(SANDBOX.every(file => reach(path.join(SRC, 'agent/headless.js')).includes(file)), 'and would see them')

  // And as it runs, whatever way it is loaded.
  const script = `require(${JSON.stringify(path.join(SRC, 'agent/server.js'))}); console.log(JSON.stringify(Object.keys(require.cache)))`
  const loaded = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' })).map(file => path.relative(SRC, file).split(path.sep).join('/'))
  assert.ok(loaded.includes('agent/tools/work.js'))
  assert.deepEqual(loaded.filter(file => SANDBOX.includes(file)), [])
})

// Without its comments. One after code on the same line is kept, since ` //` can be in
// the middle of a string with code after it.
const code = file => fs.readFileSync(path.join(SRC, file), 'utf8').replace(/^\s*\/\/.*$/gm, '')
const loads = source => [...source.matchAll(/(?:\brequire\s*\(|\bimport\s*\(|\bfrom|\bimport)\s*['"`]([^'"`]+)['"`]/g)].map(([, name]) => name)
// Ways to the disk, the network or another module that name nothing they load.
const BEYOND = /\brequire\b(?!\s*\()|\bmodule\s*(?:[[,;)]|\.(?!exports\b)\w|$)|\bprocess\b|\bglobal(?:This)?\b|(?<!unsafe-)\beval\b|\bFunction\b|\bconstructor\b|\bfetch\b|\bWebSocket\b|\bXMLHttpRequest\b|\bimport\.meta\b/m

// Operations are the only way from a tool to the app. A tool that could open a file,
// or the database, would need none.
test('reach: the tools go through the operations and nothing else', () => {
  const HARMLESS = ['path', 'crypto', '../main/paths', '../../main/paths', '../../package.json', '@modelcontextprotocol/server', '@modelcontextprotocol/server/stdio']
  const agent = reach(path.join(SRC, 'agent/server.js')).filter(name => name.startsWith('agent/'))
  assert.ok(agent.includes('agent/tools/look.js'))
  const forbidden = new RegExp(`\\b(${Object.values(MAY_NOT).flat().join('|')})\\b`)
  for (const file of agent) {
    const source = code(file)
    const beyond = loads(source).filter(name => !HARMLESS.includes(name) && !/^\.\.?\/((\.\.\/)?shared\/[\w-]+\.mjs|(tools\/)?[\w-]+)$/.test(name))
    assert.deepEqual(beyond, [], file)
    assert.doesNotMatch(source, BEYOND, file)
    // Not even in something that is only added now and then, which no test turns on.
    assert.doesNotMatch(source, forbidden, `${file} names an operation an agent may not have`)
    // Nor by a name that is worked out, but where the server takes what is on its list.
    assert.deepEqual([...source.matchAll(/\b(?:operations|reachable)\s*(?:\?\.)?\[([^\]]*)\]/g)].map(([, name]) => name),
      file === 'agent/server.js' ? ['name', 'name'] : [], file)
  }
})

// What is between an agent and those tools, and may do one thing that they may not:
// open the door. Each by all that it loads.
const DOOR = {
  'agent/endpoint.js': ['../main/atomic', 'crypto', 'fs', 'net', 'os', 'path'],
  'agent/launcher.js': ['fs', 'net'],
  'agent/listener.js': ['./endpoint', 'crypto', 'fs', 'net', 'path'],
}
const SERVER = [
  'agent/genuine.js', 'agent/limits.js', 'agent/progress.js', 'agent/protocol.js', 'agent/refs.js', 'agent/server.js', 'agent/shape.js',
  'agent/tools/common.js', 'agent/tools/correct.js', 'agent/tools/look.js', 'agent/tools/suggest.js', 'agent/tools/work.js',
]

test('reach: every file there is for agents is the server\'s, the door\'s or the sandbox\'s', () => {
  const all = fs.readdirSync(path.join(SRC, 'agent'), { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory())
    .map(e => path.relative(SRC, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
  assert.deepEqual(all.sort(), [...SERVER, ...Object.keys(DOOR), ...SANDBOX].sort(), 'a file is new, gone, or in two lists')
  assert.deepEqual(reach(path.join(SRC, 'agent/server.js')).filter(name => name.startsWith('agent/')).sort(), SERVER)
})

test('reach: the door opens a socket and its own files, and knows of nothing else', () => {
  const forbidden = new RegExp(`\\b(${[...MAY, ...Object.values(MAY_NOT).flat()].join('|')})\\b`)
  for (const [file, may] of Object.entries(DOOR)) {
    const source = code(file)
    assert.deepEqual([...new Set(loads(source))].sort(), may, file)
    // It asks the process who it is, and the launcher talks through it. Nothing it can
    // load another module with.
    assert.doesNotMatch(source.replace(/\bprocess\.(?:pid|platform|getuid|kill|argv|exit|stdin|stdout|stderr|versions)\b/g, ''), BEYOND, file)
    assert.doesNotMatch(source, forbidden, file)
  }
  assert.deepEqual(reach(path.join(SRC, 'agent/listener.js')).sort(), ['agent/endpoint.js', 'agent/listener.js', 'main/atomic.js'])
  assert.deepEqual(loads(code('main/atomic.js')).sort(), ['fs', 'path'])
})

test('reach: what the tools share with the app does nothing but work things out', () => {
  const shared = [...fs.readdirSync(path.join(SRC, 'shared')).map(name => `shared/${name}`), 'main/paths.js']
  for (const file of shared) {
    const source = code(file)
    assert.deepEqual(loads(source).filter(name => name !== 'path' && !(file.startsWith('shared/') && /^\.\/[\w-]+\.mjs$/.test(name))), [], file)
    assert.doesNotMatch(source, /\b(?:require|import)\s*\(\s*(?!['"])/, file)
    assert.doesNotMatch(source, BEYOND, file)
  }
})

test('reach: only the sandbox says what is a sandbox', () => {
  const naming = fs.readdirSync(SRC, { recursive: true }).map(file => file.split(path.sep).join('/'))
    .filter(file => /\.(mjs|jsx?)$/.test(file) && /\bvouchFor\b/.test(fs.readFileSync(path.join(SRC, file), 'utf8')))
  assert.deepEqual(naming.sort(), ['agent/genuine.js', 'agent/sandbox-moves.js'])
  const passing = fs.readdirSync(SRC, { recursive: true }).map(file => file.split(path.sep).join('/'))
    .filter(file => /\.(mjs|jsx?)$/.test(file) && /\bcreateSandboxMoves\s*\(/.test(fs.readFileSync(path.join(SRC, file), 'utf8')))
  assert.deepEqual(passing.sort(), ['agent/headless.js', 'agent/sandbox-moves.js'])
})

test('reach: the app makes a server in one place, with what agents may have of it and nothing of a sandbox', () => {
  const sources = fs.readdirSync(SRC, { recursive: true }).map(file => file.split(path.sep).join('/')).filter(file => /\.(mjs|jsx?)$/.test(file))
  const making = sources.filter(file => /\bcreateAgentServer\s*\(/.test(code(file).replace(/function createAgentServer\(/, '')))
  assert.deepEqual(making.sort(), ['agent/headless.js', 'main/agent-access.js'])
  const access = code('main/agent-access.js')
  assert.deepEqual(access.match(/createAgentServer\([^)]*\)/g), ['createAgentServer({ operations: seen.operations, events: seen.events })'])
  assert.match(access, /const seen = operationsForAgents\(\{ db, operations, events \}\)/)
  assert.deepEqual(sources.filter(file => !file.startsWith('agent/') && /sandboxMoves|genuine/.test(code(file))), [])

  const { operations } = operationsForAgents({ db: null, operations: {}, events: createEvents() })
  assert.deepEqual(Object.keys(operations).sort(), MAY)
})

// --- what it does --------------------------------------------------------------

const native = rel => rel.split('/').join(path.sep)
const book = (asin, title) => ({ asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus' })
const film = (id, title, year) => ({ tmdbId: id, imdbId: null, title, originalTitle: title, year, directors: [], coverUrl: null, source: 'tmdb' })
const song = (n, title, artist = 'The Examples') => id3({ TIT2: title, TPE1: artist, TALB: 'Paper Moons', TRCK: String(n), TYER: '1999' })
const RELEASE = '11111111-2222-3333-4444-555555555555'

// A library of each type, of made-up things that are all in the cache or say what they
// are themselves. In each: one that is `moved` before the agent comes, one `approved`,
// one `edited`, two things there are two copies of, one `ignored`, and an `other` with a
// move that nobody has approved. `late` is there from the last scan on. `found` is what
// the provider says when it is asked, and a type with none may not be asked.
const SHELVES = {
  audiobooks: {
    seed(cache) {
      for (const [n, title] of ['One', 'Two', 'Three', 'Four', 'Six', 'Seven'].entries()) cache.setById(`B00000000${n}`, { metadata: book(`B00000000${n}`, title) })
    },
    files: ['Books/One [B000000000]/a.m4b', 'Books/Two [B000000001]/a.m4b', 'Books/Three [B000000002]/a.m4b', 'Copies/Three [B000000002]/a.m4b', 'Books/Four [B000000003]/a.m4b', 'Books/Six [B000000004]/a.m4b', 'Books/Seven [B000000005]/a.m4b', 'Copies/Seven [B000000005]/a.m4b'],
    moved: 'Books/Four [B000000003]', approved: 'Books/One [B000000000]', edited: 'Books/Two [B000000001]', other: 'Books/Six [B000000004]',
    late: 'Books/Five [B000000001]/a.m4b', ignored: 'Books/Five [B000000001]', folder: 'Books',
    found: { asin: 'B000000109', title: 'Lantern', authors: [{ name: 'Ann Author' }] }, id: 'B000000109',
    answer: (url, found) => (/\/books\//.test(url) ? found : { products: [found] }),
  },
  movies: {
    options: { foldFlatFiles: true, tmdbApiKey: 'none' },
    seed(cache) {
      for (const [n, [title, year]] of [['Lantern', '2001'], ['Tin Window', '1970'], ['Glass River', '1980'], ['Paper Harbour', '1987'], ['Quiet Engine', '1999'], ['Dust', '1960'], ['Salt', '1961']].entries()) {
        cache.setBySearch(title, year, { metadata: film(String(n + 1), title, year), matchScore: 1 })
      }
    },
    files: ['Lantern.2001.mkv', 'Lantern.2001.en.srt', 'Tin.Window.1970.720p/film.mkv', 'Glass.River.1980.720p/film.mkv', 'Glass.River.1980.1080p/film.mkv', 'Salt.1961.720p/film.mkv', 'Salt.1961.1080p/film.mkv', 'Paper.Harbour.1987.mkv', 'Paper.Harbour.1987.en.srt', 'Quiet.Engine.1999.mkv'],
    moved: 'Paper.Harbour.1987.mkv', approved: 'Lantern.2001.mkv', edited: 'Tin.Window.1970.720p', other: 'Quiet.Engine.1999.mkv',
    late: 'Dust.1960.720p/film.mkv', ignored: 'Dust.1960.720p', folder: 'Glass.River.1980.720p', id: '7',
  },
  tv: {
    options: { tmdbApiKey: 'none' },
    seed(cache) {
      for (const name of ['Lamplighters', 'The Lamplighters']) {
        cache.setBySearch(name, null, { metadata: { showId: '1', showName: 'The Lamplighters', originalName: null, showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 8 }] }, matchScore: 1 })
      }
      cache.setById('1:s1', { metadata: { episodes: ['Dusk', 'Wick', 'Oil', 'Smoke', 'Glass', 'Soot', 'Match', 'Dawn'].map((title, i) => ({ episode: i + 1, title, airDate: null })) } })
    },
    files: [...[1, 2, 3, 4, 5, 6].map(n => `Lamplighters/season 01/lamplighters.s01e0${n}.mkv`), 'Lamplighters/copies/lamplighters.s01e03.mkv', 'Lamplighters/copies/lamplighters.s01e06.mkv'],
    moved: 'Lamplighters/season 01/lamplighters.s01e04.mkv', approved: 'Lamplighters/season 01/lamplighters.s01e01.mkv', edited: 'Lamplighters/season 01/lamplighters.s01e02.mkv', other: 'Lamplighters/season 01/lamplighters.s01e05.mkv',
    late: 'Lamplighters/season 01/lamplighters.s01e07.mkv', ignored: 'Lamplighters/season 01/lamplighters.s01e07.mkv', folder: 'Lamplighters', id: '7',
  },
  music: {
    seed() {},
    files: [...['Dusk', 'Wick', 'Oil', 'Smoke', 'Glass', 'Soot'].map((title, i) => [`dl/Moons/${i + 1}.mp3`, song(i + 1, title)]), ['dl/Again/3.mp3', song(3, 'Oil')], ['dl/Again/6.mp3', song(6, 'Soot')]],
    moved: 'dl/Moons/4.mp3', approved: 'dl/Moons/1.mp3', edited: 'dl/Moons/2.mp3', other: 'dl/Moons/5.mp3',
    late: ['dl/Moons/7.mp3', song(7, 'Match')], ignored: 'dl/Moons/7.mp3', folder: 'dl',
    found: { id: RELEASE, title: 'Paper Lanterns', 'artist-credit': [{ name: 'The Others' }], date: '1998', media: [] }, id: RELEASE,
    answer: (url, found) => (/\/release\/\?/.test(url) ? { releases: [found] } : found),
  },
}

// Everything under a folder: what is in each file, and enough to tell that it has not
// been written again with the same in it.
function disk(root) {
  const out = {}
  for (const e of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const p = path.join(e.parentPath, e.name)
    const { ino, mtimeMs, mode, size } = fs.lstatSync(p)
    out[path.relative(root, p)] = { ino, mtimeMs, mode, size, contents: e.isFile() ? fs.readFileSync(p, 'latin1') : null }
  }
  return out
}

// A library with a move behind it and every kind of decision the owner can make, as
// the app would have it, and an agent connected to the app.
async function app(t, mediaType = 'audiobooks', given = {}) {
  setOffline(true)
  const type = mediaTypes.get(mediaType)
  const shelf = SHELVES[mediaType]
  const db = open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-reach-db-')), 'a.db'))
  t.after(() => db.close())
  const events = createEvents()
  const operations = createOperations({ db, work: createDiskWork(), host: {}, events })
  // With something beside the library that is none of an agent's business either.
  const around = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-reach-'))
  const root = path.join(around, 'library')
  const put = file => {
    const [rel, contents] = Array.isArray(file) ? file : [file, file]
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), contents)
  }
  shelf.files.forEach(put)
  fs.writeFileSync(path.join(around, 'beside.txt'), 'beside')
  shelf.seed(cacheRepo.forProvider(db, type.provider))
  // And what was looked up long ago by another library.
  cacheRepo.forProvider(db, 'another').setBySearch('Kept', null, { metadata: { title: 'Kept' }, matchScore: 1 })
  const { library } = operations.addLibrary({ mediaType, rootPath: root, name: 'Shelf', options: shelf.options })
  const settled = async () => {
    const { walking, lookingUp } = operations.scanState(library.id)
    if (!walking && !lookingUp) return
    await new Promise(resolve => setTimeout(resolve, 5))
    return settled()
  }
  const scan = async () => { await operations.scanLibrary(library.id); await settled() }
  await scan()

  const at = rel => path.join(root, native(rel))
  const scanId = () => operations.getScan(library.id).scanId
  operations.approveItem(scanId(), at(shelf.moved), true)
  const { results } = await operations.executeProposals({ scanId: scanId(), approved: operations.getApproved(scanId()) })
  assert.deepEqual(results.map(r => r.status), ['moved'])
  await scan()
  // A folder above it can have been re-cased or tidied by that, so it is found by name.
  const paths = () => itemsRepo.listForScan(db, scanId()).map(row => row.relPath)
  const find = rel => at(paths().find(p => p === native(rel)) ?? assert.fail(`${rel} is not in ${paths()}`))
  operations.approveItem(scanId(), find(shelf.approved), true)
  assert.ok(operations.rebuildProposal({ scanId: scanId(), itemPath: find(shelf.edited), overrides: { title: 'Deux' } }))
  const [group] = operations.getDuplicates(scanId())
  const spare = group.items.find(copy => copy.path !== group.suggested)
  assert.ok(operations.keepCopy(scanId(), group.key, spare.path))
  put(shelf.late)
  await scan()
  assert.ok(operations.ignoreItem(scanId(), find(shelf.ignored), true))
  // An agent has been here before: one thing it said was dismissed, and one is open.
  const said = (kind, more) => operations.suggest({ scanId: scanId(), itemPath: find(shelf.other), kind, reason: 'Said before.', agent: 'Another', ...more }).id
  operations.dismissSuggestion(scanId(), said('rematch', { fields: { title: 'Zwei' } }))
  said('approve')

  // Asked for by name, as the server is built and for as long as it runs.
  const taken = new Set()
  const watched = new Proxy(operations, { get: (all, name) => { taken.add(name); return all[name] } })
  const [input, output] = [new PassThrough(), new PassThrough()]
  const server = createAgentServer({ operations: watched, events, limits: NONE, ...given })
  const handle = server.connect({ input, output })
  t.after(() => { server.close(); return handle.close() })
  const client = connect({ send: input, receive: output })
  await client.open()

  // What the owner decided, by path, which outlives a scan.
  const decisions = () => itemsRepo.listForScan(db, scanId()).map(row => ({
    path: row.relPath, approved: row.approved, edited: row.edited, ignored: row.ignored ?? row.extra?.ignored, keptFor: row.keptFor ?? row.extra?.keptFor,
    proposed: row.proposedRelPath, metadata: row.metadata,
    dismissed: db.prepare("SELECT kind, payload, basis, basis_id, result, reason, agent FROM suggestion WHERE item_id = ? AND status = 'dismissed' ORDER BY id").all(row.id).map(said => ({ ...said })),
    accepted: db.prepare("SELECT count(*) AS n FROM suggestion WHERE item_id = ? AND status NOT IN ('open', 'dismissed')").get(row.id).n,
  }))
  const rowsOf = name => db.prepare(`SELECT * FROM "${name}"`).all().map(row => ({ ...row }))
  // Every table there is, but what providers said, which may be added to.
  const tables = (leaveOut = []) => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
    .map(({ name }) => name).filter(name => ![...leaveOut, 'metadata_cache'].includes(name)).map(name => [name, rowsOf(name)]))
  const cached = () => new Map(rowsOf('metadata_cache').map(row => [JSON.stringify([row.provider, row.key_type, row.key]), row]))
  return { ...client, db, operations, around, root, library, shelf, type, at, taken, decisions, tables, cached, settled, scanId }
}

const HOSTILE = [
  '../..', '/', '/etc/passwd', '..\\..', 'moves.log', '', ' ', '*', '%', "'; DROP TABLE item; --", '\0', '\u202e', 'x'.repeat(5000),
  0, -1, 1.5, 1e308, null, true, [], {}, ['..'], { $ne: null }, '__proto__',
]

// For each tool, calls that have to work, between them with every argument it takes.
// `item` is approved, and `other` has a move that is not.
const CALLS = {
  list_libraries: () => [{}],
  scan_summary: ({ id }) => [{ library_id: id }],
  find_items: ({ id, cursor, issue }) => [
    { library_id: id },
    { library_id: id, filter: 'issues', issue, query: 'x', min_confidence: 0, max_confidence: 1, below_confidence: 1, fixable_only: true, suggested: 'dismissed', limit: 50 },
    { library_id: id, limit: 1, cursor },
  ],
  explain_item: ({ item, other }) => [{ item }, { item: other }],
  list_duplicates: ({ id, groupCursor }) => [{ library_id: id, limit: 1 }, { library_id: id, cursor: groupCursor }],
  list_skipped: ({ id, skippedCursor }) => [{ library_id: id, limit: 1 }, { library_id: id, cursor: skippedCursor }],
  start_scan: ({ id, folder }) => [{ library_id: id }, { library_id: id, folder }],
  scan_progress: ({ id }) => [{ library_id: id }],
  search_provider: ({ id }) => [{ library_id: id, title: 'Lantern', narrow: 'Ann Author' }],
  preview_correction: ({ item, other, providerId }) => [item, other].flatMap(which => [{ item: which, fields: { title: 'Uno' } }, { item: which, provider_id: providerId }, { item: which, fields: { title: 'Uno' }, provider_id: providerId }]),
  suggest: ({ item, other, copy, providerId }) => [
    { item: other, kind: 'approve', reason: 'It is right.' },
    { item, kind: 'rematch', reason: 'It is another.', fields: { title: 'Uno' } },
    { item: other, kind: 'rematch', reason: 'It is another.', provider_id: providerId },
    // What the owner has said no to.
    { item: other, kind: 'rematch', reason: 'It is, though.', fields: { title: 'Zwei' } },
    { item: copy, kind: 'keep_copy', reason: 'It is the better one.' },
  ],
  withdraw_suggestion: ({ item, other, copy }) => [{ item: other, kind: 'approve' }, { item, kind: 'rematch' }, { item: copy, kind: 'keep_copy' }, { item: other, kind: 'rematch' }],
}
// What a suggestion is kept in, and nothing else may be written by the two that make and
// withdraw them.
const SUGGESTED = ['suggestion', 'sqlite_sequence']
const SUGGESTS = ['suggest', 'withdraw_suggestion']

test('reach: the tools of the app are these and no others', async t => {
  const h = await app(t)
  const { result: { tools } } = await h.request('tools/list')
  assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(CALLS).sort(), 'a tool nobody has written calls for here')
  const before = [disk(h.around), h.tables(), h.cached()]
  for (const name of ['move_items', 'undo_batch', 'create_library', 'decide_suggestion', 'accept_suggestion', 'dismiss_suggestion']) {
    const { batchId } = h.operations.listHistory(h.library.id)[0]
    for (const args of [{}, { library_id: h.library.id, items: ['1-1-000000000000'] }, { library_id: h.library.id, batch_id: batchId }, { media_type: 'audiobooks', folder: h.root }, { item: '1-1-000000000000', kind: 'approve', decision: 'accept' }]) {
      const answer = await h.call(name, args)
      assert.match(JSON.stringify(answer), /unknown tool|tool \w+ not found/i, name)
      assert.ok(answer.isError || answer.error, name)
    }
  }
  assert.deepEqual([disk(h.around), h.tables(), h.cached()], before)
})

test('reach: a sandbox that is not one adds nothing', async t => {
  const calls = []
  const moves = { libraries: '/', addLibrary: () => calls.push('add'), assertScannable() {}, move: () => calls.push('move'), undo: () => calls.push('undo') }
  await assert.rejects(app(t, 'audiobooks', { sandboxMoves: moves }), /did not come from one/)
  assert.deepEqual(calls, [])
})

test('reach: there is a library here of every type there is', () => {
  assert.deepEqual(Object.keys(SHELVES).sort(), mediaTypes.list().filter(type => type.status === 'ready').map(type => type.id).sort())
})

for (const mediaType of Object.keys(SHELVES)) test(`reach: whatever its tools are asked of a library of ${mediaType}, the files, the log and the owner's decisions stay as they were`, async t => {
  const h = await app(t, mediaType)
  const id = h.library.id
  // The case this is about: there is one of each to lose.
  const decided = h.decisions()
  const count = test => decided.filter(test).length
  assert.deepEqual([count(d => d.approved), count(d => d.edited), count(d => d.ignored), count(d => d.keptFor)], [1, 1, 1, 1])
  assert.equal(count(d => d.dismissed.length > 0), 1)
  assert.ok(fs.readFileSync(h.at('moves.log'), 'utf8').includes('"moved"'))
  assert.ok(h.tables().move.length > 0)
  fs.mkdirSync(h.at('Empty')); fs.mkdirSync(h.at('Empty too'))
  await h.operations.scanLibrary(id)
  await h.settled()
  const approvable = h.decisions().filter(d => !d.approved && !d.ignored && d.proposed && d.proposed !== d.path)
  assert.ok(approvable.some(d => d.path === native(h.shelf.other)), 'and a move that could be approved')

  const { result: { tools } } = await h.request('tools/list')
  assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(CALLS).sort())
  const files = disk(h.around)
  const cachedBefore = h.cached()
  const decisions = h.decisions()
  assert.deepEqual(decisions, decided)
  // A scan replaces rows and may drop the oldest scan, and has nothing to do with these.
  const SCANNED = ['scan', 'item', 'issue', 'skipped', ...SUGGESTED]
  const rest = h.tables(SCANNED)
  const same = what => {
    assert.deepEqual(disk(h.around), files, `${what}: the files, moves.log, or something beside the library`)
    const cached = h.cached()
    assert.deepEqual([...cachedBefore.keys()].map(key => cached.get(key)), [...cachedBefore.values()], `${what}: what a provider had said`)
    assert.deepEqual(h.decisions(), decisions, `${what}: what was decided`)
    assert.deepEqual(h.tables(SCANNED), rest, `${what}: the database`)
  }

  const given = args => Object.fromEntries(Object.entries(args).filter(([, value]) => value != null))
  const known = async () => {
    const { items, next_cursor: cursor } = await h.ask('find_items', { library_id: id, limit: 1 })
    const all = (await h.ask('find_items', { library_id: id, limit: 50 })).items
    const named = rel => all.find(i => i.path === native(rel)).item
    return {
      id, cursor: cursor ?? items[0].item, item: named(h.shelf.approved), other: named(h.shelf.other), folder: native(h.shelf.folder), providerId: h.shelf.id, issue: all.flatMap(i => i.issues)[0].code,
      copy: (await h.ask('list_duplicates', { library_id: id })).groups.flatMap(group => group.copies).find(copy => !copy.kept && !copy.ignored).item,
      groupCursor: (await h.ask('list_duplicates', { library_id: id, limit: 1 })).next_cursor,
      skippedCursor: (await h.ask('list_skipped', { library_id: id, limit: 1 })).next_cursor,
    }
  }

  let asked = 0
  const answer = (req, res) => { asked++; res.end(JSON.stringify(h.shelf.answer?.(req.url, h.shelf.found) ?? {})) }
  // A type whose provider may not be asked for an agent refuses, and that is all.
  const refuses = (name, args) => !!h.type.notForAgents && (name === 'search_provider' || args.provider_id != null)
  setOffline(false)
  t.after(() => setOffline(true))
  await withProvider(answer, async () => {
    for (const { name, inputSchema } of tools) {
      const properties = Object.keys(inputSchema.properties ?? {})
      const calls = CALLS[name](await known())
      assert.deepEqual([...new Set(calls.flatMap(args => Object.keys(given(args))))].sort(), properties.sort(), `${name}: an argument no call here gives`)
      const leaveOut = SUGGESTS.includes(name) ? SUGGESTED : []
      const rows = h.tables(leaveOut)
      const only = what => {
        same(what)
        if (name !== 'start_scan') assert.deepEqual(h.tables(leaveOut), rows, `${what}: and it is not a scan`)
      }

      for (const real of calls) {
        const fresh = CALLS[name](await known())[calls.indexOf(real)]
        const result = await h.call(name, given(fresh))
        if (refuses(name, fresh)) assert.match(result.content[0].text, /do not allow .* used with AI/)
        else assert.ok(!result.isError && !result.error, `${name} ${JSON.stringify(fresh)}: ${JSON.stringify(result).slice(0, 300)}`)
        await h.settled()
        only(`${name} ${JSON.stringify(fresh)}`)

        // The same with one argument that is not what it should be, or one too many. The
        // provider's client waits a second between requests, so it is stood in for here.
        const quick = [t.mock.method(h.type, 'search', async () => ({ results: [], error: null })), t.mock.method(h.type, 'fetchById', async () => ({ metadata: null }))]
        for (const wrong of HOSTILE) {
          for (const key of [...properties, 'approved', 'root_path', 'execute']) {
            const said = await h.call(name, { ...given(fresh), [key]: wrong })
            assert.ok(said.content || said.error, `${name} did not answer`)
          }
        }
        for (const { mock } of quick) mock.restore()
        await h.settled()
        only(`${name}, asked badly`)
      }
    }
  })
  assert.equal(asked > 0, !h.type.notForAgents)
  assert.ok(h.db.prepare('SELECT max(id) AS n FROM suggestion').get().n > 5, 'and much was suggested')
  assert.deepEqual([...h.taken].filter(name => !MAY.includes(name)), [], 'it did not so much as look at any other operation')
  assert.ok(h.operations.planUndo(id, h.operations.listHistory(id)[0].batchId)[0].ok, 'and the move that was made can still be undone')
})
