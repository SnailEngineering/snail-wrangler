const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// Everything here happens in a temp folder of this file's own: the one `os` gives
// from now on, which is the one the sandbox looks in.
const systemTemp = os.tmpdir()
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(systemTemp, 'sw-sandbox-test-')))
const useTemp = dir => { for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = dir }
useTemp(temp)
delete process.env.TMDB_API_KEY
test.after(() => fs.rmSync(temp, { recursive: true, force: true }))

const { openSandbox, isSandbox } = require('../src/agent/sandbox')
const { createSandboxMoves } = require('../src/agent/sandbox-moves')
const { createOperations, createEvents } = require('../src/main/operations')
const { createDiskWork } = require('../src/main/disk-work')
const { getJson, setOffline } = require('../src/main/http')
const disk = require('../src/main/disk-writes')
const executor = require('../src/main/executor')
const mainDb = require('../src/main/db')
const session = require('../src/main/session')
const cacheRepo = require('../src/main/db/repo/cache')
const itemsRepo = require('../src/main/db/repo/items')
const scansRepo = require('../src/main/db/repo/scans')
const { reach } = require('./support/reach')

const MARKER = '.snail-wrangler-sandbox'
const windows = process.platform === 'win32'
const ONE = path.join('Books', 'One [B000000001]')
const TWO = path.join('Books', 'Two [B000000002]')
const book = (asin, title) => ({ asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null })

// Everything under a folder, links as links, with what is in each file.
function contents(dir) {
  const out = {}
  const walk = at => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const p = path.join(at, e.name)
      const rel = path.relative(dir, p).split(path.sep).join('/')
      if (e.isSymbolicLink()) out[rel] = 'link'
      else if (e.isDirectory()) { out[`${rel}/`] = null; walk(p) }
      else out[rel] = fs.readFileSync(p, 'utf8')
    }
  }
  walk(dir)
  return out
}

// Somebody's real files. Whatever a test does, they are the same afterwards.
function outside(t, files = { 'Real/keep.m4b': 'precious' }) {
  const dir = fs.mkdtempSync(path.join(temp, 'outside-'))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  const before = contents(dir)
  t.after(() => assert.deepEqual(contents(dir), before, 'the files outside are as they were'))
  return dir
}

const linkFolder = (target, at) => fs.symlinkSync(target, at, 'junction')

function opened(t, options) {
  const sandbox = openSandbox(options)
  t.after(() => sandbox.close())
  return sandbox
}

// Two books in a sandbox, scanned, each with somewhere to go.
async function shelf(t) {
  const sandbox = opened(t)
  const events = createEvents()
  const operations = createOperations({ db: sandbox.db, work: createDiskWork(), host: {}, events })
  const moves = createSandboxMoves(operations, sandbox)
  const root = path.join(sandbox.libraries, 'shelf')
  const cache = cacheRepo.forProvider(sandbox.db, 'audnexus')
  for (const [rel, asin, title] of [[ONE, 'B000000001', 'One'], [TWO, 'B000000002', 'Two']]) {
    cache.setById(asin, { metadata: book(asin, title) })
    fs.mkdirSync(path.join(root, rel), { recursive: true })
    fs.writeFileSync(path.join(root, rel, 'a.m4b'), title)
  }
  const { library } = moves.addLibrary({ mediaType: 'audiobooks', folder: 'shelf', name: 'Books' })
  const scan = async () => {
    const done = new Promise(resolve => {
      const stop = events.on(channel => { if (channel === 'metadata:done') { stop(); resolve() } })
    })
    const { scanId } = await operations.scanLibrary(library.id)
    await done
    return scanId
  }
  const at = rel => path.join(root, rel)
  const files = () => Object.fromEntries(Object.entries(contents(root)).filter(([p]) => p !== 'moves.log'))
  return { sandbox, events, operations, moves, root, library, at, files, scan, scanId: await scan() }
}

const MOVED = {
  'Ann Author/': null,
  'Ann Author/One [B000000001]/': null, 'Ann Author/One [B000000001]/a.m4b': 'One',
  'Ann Author/Two [B000000002]/': null, 'Ann Author/Two [B000000002]/a.m4b': 'Two',
}

// --- opening ----------------------------------------------------------------

test('sandbox: a new one is made in the temp folder, and deleted when it is closed', () => {
  const sandbox = openSandbox()
  assert.equal(path.dirname(sandbox.dir), temp)
  assert.match(path.basename(sandbox.dir), /^sw-headless-.{6}$/)
  assert.deepEqual(fs.readdirSync(sandbox.dir).sort(), [MARKER, 'libraries', 'profile'])
  assert.ok(fs.existsSync(path.join(sandbox.dir, 'profile', 'snail-wrangler.db')))
  if (!windows) assert.equal(fs.statSync(sandbox.dir).mode & 0o777, 0o700)
  sandbox.close()
  assert.equal(fs.existsSync(sandbox.dir), false)
  sandbox.close()
})

// A sandbox as an earlier run left it: made here by hand, so that nothing is
// open on it.
function leftBehind(name = `sw-headless-${Math.random().toString(36).slice(2, 8)}`, parent = temp) {
  const dir = path.join(parent, name)
  for (const folder of ['profile', 'libraries']) fs.mkdirSync(path.join(dir, folder), { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  fs.writeFileSync(path.join(dir, MARKER), `snail-wrangler sandbox ${name}\n`)
  return dir
}

test('sandbox: one made before is opened again, and kept', () => {
  const dir = leftBehind()
  fs.writeFileSync(path.join(dir, 'libraries', 'a.txt'), 'a')
  const sandbox = openSandbox({ dir })
  assert.equal(sandbox.dir, dir)
  sandbox.close()
  assert.equal(fs.readFileSync(path.join(dir, 'libraries', 'a.txt'), 'utf8'), 'a')
})

const REFUSED = /cannot be used as a sandbox/

test('sandbox: a folder that is not one is refused, and left as it was', t => {
  const refused = dir => assert.throws(() => openSandbox({ dir }), REFUSED, String(dir))
  refused(os.homedir())
  refused(temp)
  refused(systemTemp)
  refused(outside(t))
  for (const nothing of [null, '', 7, 'sw-headless-relative', path.join(temp, 'sw-headless-gone')]) refused(nothing)

  // The right name, and no marker, or one that is not this folder's.
  refused(outside(t, { 'profile/x': '', 'libraries/x': '' }))
  const bare = leftBehind()
  fs.rmSync(path.join(bare, MARKER))
  refused(bare)
  fs.writeFileSync(path.join(bare, 'libraries', MARKER), `snail-wrangler sandbox ${path.basename(bare)}\n`)
  refused(bare)
  fs.writeFileSync(path.join(bare, MARKER), 'snail-wrangler sandbox sw-headless-other1\n')
  refused(bare)
  assert.deepEqual(fs.readdirSync(path.join(bare, 'profile')), [], 'no database was made in it')

  // A marker and no name, and a good one that is not directly in the temp folder.
  refused(leftBehind('my-books'))
  const parent = fs.mkdtempSync(path.join(temp, 'parent-'))
  refused(leftBehind('sw-headless-deeper', parent))
  refused(`${leftBehind()}${path.sep}..${path.sep}${path.basename(leftBehind())}`)
})

test('sandbox: a mounted volume or a network path is refused by its name alone', t => {
  const seen = []
  for (const name of ['lstatSync', 'statSync', 'existsSync', 'readFileSync', 'mkdtempSync']) {
    const real = fs[name]
    t.mock.method(fs, name, (p, ...rest) => { seen.push(String(p)); return real(p, ...rest) })
  }
  const native = fs.realpathSync.native
  t.mock.method(fs.realpathSync, 'native', p => { seen.push(String(p)); return native(p) })

  const shared = [
    '/Volumes/x', '/volumes/x/sw-headless-abcdef', '/Volumes', '/tmp/../Volumes/x', '//server/share', '\\\\server\\share',
    '/System/Volumes/Data/Volumes/x',
  ]
  for (const dir of shared) assert.throws(() => openSandbox({ dir }), REFUSED, dir)
  t.after(() => useTemp(temp))
  for (const dir of shared) {
    useTemp(dir)
    assert.throws(() => openSandbox(), REFUSED, `TMPDIR=${dir}`)
  }
  useTemp('relative')
  assert.throws(() => openSandbox(), REFUSED)
  useTemp(temp)

  const sandbox = opened(t)
  for (const p of shared) assert.equal(sandbox.holds(p), false)
  assert.deepEqual(seen.filter(p => /volumes|server/i.test(p)), [], 'nothing was asked of the disk')
})

// The spelling says nothing of where a link, or a mapped drive, really is. Only
// the answer is pretended, and nothing may be asked about it.
test('sandbox: a folder that turns out to be on a mounted volume is refused', t => {
  const dir = leftBehind()
  for (const away of ['/Volumes/made-up', '//server/made-up']) {
    for (const asked of [temp, dir]) {
      const seen = []
      for (const name of ['lstatSync', 'existsSync', 'readFileSync', 'mkdtempSync']) {
        const real = fs[name]
        t.mock.method(fs, name, (p, ...rest) => {
          if (!String(p).includes('made-up')) return real(p, ...rest)
          seen.push(name)
          throw new Error('asked')
        })
      }
      const native = fs.realpathSync.native
      t.mock.method(fs.realpathSync, 'native', p => (p === asked ? `${away}/${path.basename(p)}` : native(p)))
      assert.throws(() => openSandbox(asked === dir ? { dir } : {}), /cannot be used as a sandbox: .* on a mounted volume/)
      assert.deepEqual(seen, [])
      t.mock.restoreAll()
    }
  }
})

test('sandbox: a link is refused, to a real sandbox or from inside one', t => {
  const good = leftBehind()
  const link = path.join(temp, 'sw-headless-linked')
  linkFolder(good, link)
  assert.throws(() => openSandbox({ dir: link }), REFUSED)
  assert.throws(() => openSandbox({ dir: link + path.sep }), REFUSED)

  const real = outside(t, { 'snail-wrangler.db': 'the real database' })
  for (const folder of ['profile', 'libraries']) {
    const dir = leftBehind()
    fs.rmdirSync(path.join(dir, folder))
    linkFolder(real, path.join(dir, folder))
    assert.throws(() => openSandbox({ dir }), REFUSED, folder)
  }
  const marked = leftBehind()
  fs.renameSync(path.join(marked, MARKER), path.join(marked, 'its-marker'))
  fs.linkSync(path.join(marked, 'its-marker'), path.join(marked, MARKER))
  assert.throws(() => openSandbox({ dir: marked }), REFUSED, 'the marker')
  // The file itself, under a second name.
  for (const name of ['snail-wrangler.db', 'snail-wrangler.db-wal']) {
    const dir = leftBehind()
    fs.linkSync(path.join(real, 'snail-wrangler.db'), path.join(dir, 'profile', name))
    assert.throws(() => openSandbox({ dir }), REFUSED, name)
  }
})

test('sandbox: one that other users can write to is refused', { skip: windows }, () => {
  const dir = leftBehind()
  fs.chmodSync(dir, 0o777)
  assert.throws(() => openSandbox({ dir }), REFUSED)
})

test('sandbox: a temp folder that is itself a link is followed once, and no further', t => {
  const link = path.join(temp, 'temp-link')
  linkFolder(temp, link)
  t.after(() => useTemp(temp))
  useTemp(link)
  const sandbox = opened(t)
  assert.equal(path.dirname(sandbox.dir), temp)
  assert.equal(sandbox.holds(path.join(link, path.basename(sandbox.dir), 'libraries', 'a')), true)
})

// --- closing ------------------------------------------------------------------

test('sandbox: closing deletes links and not what they lead to', t => {
  const real = outside(t)
  const sandbox = openSandbox()
  linkFolder(real, path.join(sandbox.libraries, 'link'))
  fs.linkSync(path.join(real, 'Real/keep.m4b'), path.join(sandbox.libraries, 'keep.m4b'))
  sandbox.close()
  assert.equal(fs.existsSync(sandbox.dir), false)
})

test('sandbox: closing deletes nothing that was put where it had been', t => {
  for (const replace of [
    (real, dir) => linkFolder(real, dir),
    (real, dir) => { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'new.txt'), 'new') },
  ]) {
    const real = outside(t)
    const sandbox = openSandbox()
    sandbox.db.close()
    sandbox.db.close = () => {}
    fs.renameSync(sandbox.dir, `${sandbox.dir}-away`)
    replace(real, sandbox.dir)
    const before = contents(temp)
    assert.throws(() => sandbox.close(), /was not deleted/)
    assert.deepEqual(contents(temp), before)
    assert.equal(isSandbox(sandbox), false, 'and it is closed all the same')
  }
})

test('sandbox: closing deletes the folder even when the database is closed, or will not close', () => {
  const closed = openSandbox()
  closed.db.close()
  closed.close()
  assert.equal(fs.existsSync(closed.dir), false)

  const stuck = openSandbox()
  const close = stuck.db.close.bind(stuck.db)
  stuck.db.close = () => { close(); throw new Error('disk is failing') }
  assert.throws(() => stuck.close(), /disk is failing/)
  assert.equal(fs.existsSync(stuck.dir), false)
})

// A disk mounted inside is only different in its device number.
function pretendMounted(t, at) {
  const real = fs.lstatSync
  return t.mock.method(fs, 'lstatSync', (p, options) => {
    const stat = real(p, options)
    if (stat && (p === at || String(p).startsWith(at + path.sep))) stat.dev += options?.bigint ? 1n : 1
    return stat
  })
}

test('sandbox: a disk mounted inside is not held, and stops it being deleted', t => {
  const sandbox = openSandbox()
  const mounted = path.join(sandbox.libraries, 'nas')
  fs.mkdirSync(mounted)
  fs.writeFileSync(path.join(mounted, 'film.mkv'), 'film')
  assert.equal(sandbox.holds(path.join(mounted, 'new')), true)
  const mock = pretendMounted(t, mounted)
  assert.equal(sandbox.holds(path.join(mounted, 'film.mkv')), false)
  assert.equal(sandbox.holds(path.join(mounted, 'new', 'er')), false)
  assert.throws(() => sandbox.close(), /another disk is mounted/)
  mock.mock.restore()
  assert.equal(fs.readFileSync(path.join(mounted, 'film.mkv'), 'utf8'), 'film')
})

// --- what it holds ------------------------------------------------------------

test('sandbox: it holds what is inside its libraries, wherever the links lead', t => {
  const real = outside(t)
  const sandbox = opened(t)
  const at = (...p) => path.join(sandbox.libraries, ...p)
  fs.mkdirSync(at('a', 'b'), { recursive: true })
  linkFolder(real, at('a', 'out'))
  linkFolder(at('a', 'b'), at('a', 'in'))
  linkFolder(path.join(temp, 'nowhere'), at('a', 'dangling'))

  for (const p of [at('a'), at('a', 'b', 'new', 'er'), at('a', 'in', 'new')]) assert.equal(sandbox.holds(p), true, p)
  // Where case makes no difference, another spelling is the same folder.
  const shouted = path.join(sandbox.dir, 'LIBRARIES', 'A')
  assert.equal(sandbox.holds(shouted), fs.existsSync(shouted))
  const not = [
    sandbox.libraries, sandbox.dir, path.join(sandbox.dir, 'profile', 'snail-wrangler.db'), path.join(sandbox.dir, MARKER),
    at('a', 'out'), at('a', 'out', 'Real', 'keep.m4b'), at('a', 'out', 'new'), at('a', 'dangling'), at('a', 'dangling', 'x'),
    `${at('a')}/../a/b`, `${at('a', 'out')}/../x`, at('..', '..', 'x'), `${sandbox.libraries}-other/x`, real, 'a', '', null, undefined, {},
    `${at('a')}\0`,
  ]
  for (const p of not) assert.equal(sandbox.holds(p), false, String(p))
})

test('sandbox: only one that was opened, and still is, may move anything', async t => {
  const h = await shelf(t)
  const { sandbox, operations } = h
  const like = { dir: sandbox.dir, libraries: sandbox.libraries, db: sandbox.db, holds: () => true, close() {} }
  for (const fake of [like, { ...sandbox }, Object.create(sandbox), new Proxy(sandbox, {}), null, undefined, true]) {
    assert.equal(isSandbox(fake), false)
    assert.throws(() => createSandboxMoves(operations, fake), /not one that is open/)
  }
  assert.throws(() => { 'use strict'; sandbox.holds = () => true }, TypeError)

  const before = contents(h.root)
  const real = sandbox.db.close
  sandbox.db.close = () => {}
  t.mock.method(fs, 'rmSync', () => {})
  sandbox.close()
  t.mock.restoreAll()
  t.after(() => { real.call(sandbox.db); fs.rmSync(sandbox.dir, { recursive: true }) })
  await assert.rejects(h.moves.move(h.library.id, [ONE]), /not one that is open/)
  await assert.rejects(h.moves.undo(h.library.id, 'x'), /not one that is open/)
  assert.throws(() => h.moves.addLibrary({ mediaType: 'movies', folder: 'shelf' }), /not one that is open/)
  assert.deepEqual(contents(h.root), before)
})

// --- moving and undoing ---------------------------------------------------------

test('sandbox moves: what was asked for is moved, and put back', async t => {
  const h = await shelf(t)
  const before = h.files()
  h.operations.approveItem(h.scanId, h.at(TWO), true)

  const one = await h.moves.move(h.library.id, [ONE])
  assert.deepEqual(one.results.map(r => [r.status, r.from]), [['moved', h.at(ONE)]])
  assert.ok(fs.existsSync(h.at(TWO)), 'one approved before was not asked for')
  assert.deepEqual((await h.moves.move(h.library.id, [TWO])).results.map(r => r.status), ['moved'])
  assert.deepEqual(h.files(), MOVED)

  assert.deepEqual((await h.moves.undo(h.library.id, one.batchId)).map(r => r.status), ['undone'])
  assert.ok(fs.existsSync(h.at(ONE)) && !fs.existsSync(h.at(TWO)))
  const [two] = h.operations.listHistory(h.library.id).filter(b => b.counts.moved)
  await h.moves.undo(h.library.id, two.batchId)
  assert.deepEqual(h.files(), before)
})

test('sandbox moves: a folder can be re-cased, and put back', async t => {
  const h = await shelf(t)
  fs.renameSync(h.at('Books'), h.at('ann author'))
  await h.scan()
  const before = h.files()
  const paths = [ONE, TWO].map(p => p.replace('Books', 'ann author'))
  const { results, batchId } = await h.moves.move(h.library.id, paths)
  assert.deepEqual(results.map(r => [r.status, r.reason]), [['moved', undefined], ['moved', undefined]])
  assert.deepEqual(h.files(), MOVED)
  await h.moves.undo(h.library.id, batchId)
  assert.deepEqual(h.files(), before)
})

test('sandbox moves: what cannot be moved says why, and what is not known moves nothing', async t => {
  const h = await shelf(t)
  const before = h.files()
  await assert.rejects(h.moves.move(h.library.id, [ONE, 'Books/Three']), /not in the library's newest scan/)
  await assert.rejects(h.moves.move(null, [ONE]), /no such library/)
  await assert.rejects(h.moves.move(h.library.id + 1, [ONE]), /no such library/)
  await assert.rejects(h.moves.undo(h.library.id, 'no-such-batch'), /nothing to undo/)
  h.operations.ignoreItem(h.scanId, h.at(ONE), true)
  assert.deepEqual((await h.moves.move(h.library.id, [ONE])).results.map(r => [r.status, r.reason]),
    [['error', 'it could not be approved']])
  assert.deepEqual(h.files(), before)
})

test('sandbox moves: a library is only added from inside', async t => {
  const h = await shelf(t)
  const real = outside(t)
  linkFolder(real, path.join(h.sandbox.libraries, 'link'))
  const count = h.operations.listLibraries().length
  const { sep } = path
  for (const folder of [
    real, '/Volumes/x', 'link', `link${sep}Real`, '..', '.', `..${sep}profile`, `shelf${sep}..${sep}..${sep}profile`,
    h.sandbox.dir, h.sandbox.libraries, os.homedir(),
    // Kept without its last space, which is another folder: the link.
    'link ', '', null,
  ]) {
    assert.throws(() => h.moves.addLibrary({ mediaType: 'movies', folder }), /outside the sandbox|Choose a folder/, String(folder))
  }
  assert.equal(h.operations.listLibraries().length, count)
  assert.equal(h.moves.addLibrary({ mediaType: 'movies', folder: h.root }).library.rootPath, h.root)
})

// Operations over another database, where a library with the same id is real.
test('sandbox moves: the library that is checked is the one that would be moved in', async t => {
  const h = await shelf(t)
  const real = outside(t, { [`${ONE}/a.m4b`]: 'One' })
  const db = mainDb.open(path.join(fs.mkdtempSync(path.join(temp, 'db-')), 'a.db'))
  t.after(() => db.close())
  const operations = createOperations({ db, work: createDiskWork(), host: {} })
  const { library } = operations.addLibrary({ mediaType: 'audiobooks', rootPath: real, name: 'Real' })
  assert.equal(library.id, h.library.id, 'the case this is about')
  await assert.rejects(createSandboxMoves(operations, h.sandbox).move(library.id, [ONE]), /the library is outside the sandbox/)
})

test('sandbox moves: a library whose folder became a link is refused', async t => {
  const h = await shelf(t)
  const { batchId } = await h.moves.move(h.library.id, [ONE])
  const real = outside(t, {
    'moves.log': fs.readFileSync(h.at('moves.log'), 'utf8'),
    'Ann Author/One [B000000001]/a.m4b': 'theirs', [`${TWO}/a.m4b`]: 'theirs',
  })
  fs.renameSync(h.root, `${h.root}-away`)
  linkFolder(real, h.root)
  await assert.rejects(h.moves.move(h.library.id, [TWO]), /the library is outside the sandbox/)
  await assert.rejects(h.moves.undo(h.library.id, batchId), /the library is outside the sandbox/)
})

test('sandbox moves: a source or a destination that leads outside is refused', async t => {
  const h = await shelf(t)
  const real = outside(t, { 'One [B000000001]/a.m4b': 'theirs', 'Two [B000000002]/a.m4b': 'theirs' })
  linkFolder(real, h.at('Ann Author'))
  const before = h.files()
  await assert.rejects(h.moves.move(h.library.id, [ONE, TWO]), /a destination is outside the sandbox/)
  fs.unlinkSync(h.at('Ann Author'))
  fs.renameSync(h.at('Books'), h.at('Away'))
  linkFolder(real, h.at('Books'))
  await assert.rejects(h.moves.move(h.library.id, [ONE, TWO]), /an item is outside the sandbox/)
  assert.equal(fs.existsSync(h.at('moves.log')), false)
  assert.deepEqual(h.operations.getApproved(h.scanId), [], 'and nothing was left approved')
  fs.unlinkSync(h.at('Books'))
  fs.renameSync(h.at('Away'), h.at('Books'))
  assert.deepEqual({ ...h.files(), 'Ann Author': 'link' }, before)
})

test('sandbox moves: what was approved for a call is not approved after it, and what was before still is', async t => {
  const h = await shelf(t)
  const approved = () => h.operations.getApproved(h.scanId).map(item => item.relativePath)
  fs.mkdirSync(h.at('Ann Author/One [B000000001]'), { recursive: true })
  h.operations.approveItem(h.scanId, h.at(TWO), true)
  const { results } = await h.moves.move(h.library.id, [ONE])
  assert.deepEqual(results.map(r => [r.status, r.reason]), [['error', 'destination already exists']])
  assert.ok(fs.existsSync(h.at(TWO)), 'nor was the one approved before swept up')
  assert.deepEqual(approved(), [TWO])

  // Nor when the whole batch is refused, or stops before it is through.
  fs.rmSync(h.at('Ann Author'), { recursive: true })
  const real = h.operations.executeProposals
  h.operations.executeProposals = async () => { throw new Error('not now') }
  await assert.rejects(h.moves.move(h.library.id, [ONE]), /not now/)
  assert.deepEqual(approved(), [TWO])
  await assert.rejects(h.moves.move(h.library.id, [ONE, TWO]), /not now/)
  h.operations.executeProposals = real
  assert.deepEqual(approved(), [])
})

test('sandbox moves: an approval from before goes with an item whose folder is re-cased', async t => {
  const h = await shelf(t)
  fs.renameSync(h.at('Books'), h.at('ann author'))
  await h.scan()
  const [one, two] = [ONE, TWO].map(p => p.replace('Books', 'ann author'))
  const { scanId } = h.operations.getScan(h.library.id)
  // Somewhere else altogether, so that the re-casing does not see to it.
  h.operations.rebuildProposal({ scanId, itemPath: h.at(two), overrides: { author: 'Bea Writer' } })
  h.operations.approveItem(scanId, h.at(two), true)
  await h.moves.move(h.library.id, [one])
  assert.equal(h.operations.getApproved(scanId).length, 1)
  assert.equal(path.basename(h.operations.getApproved(scanId)[0].path), path.basename(TWO))
  assert.ok(fs.existsSync(h.operations.getApproved(scanId)[0].path))
})

// It is written while the sandbox is open, so nothing that is done at startup sees it.
test('sandbox moves: nothing is looked at through a link that moves.log names', async t => {
  const h = await shelf(t)
  const real = outside(t, { 'Real/keep.m4b': 'theirs' })
  linkFolder(real, h.at('link'))
  const line = event => `${JSON.stringify({ event, batchId: 'old', from: 'Books/Gone', to: 'link/Real', kind: 'folder', timestamp: '2020-01-01T00:00:00.000Z' })}\n`
  for (const event of ['planned', 'moved']) {
    fs.writeFileSync(h.at('moves.log'), line(event))
    const looked = []
    for (const name of ['lstatSync', 'statSync', 'existsSync', 'readdirSync']) {
      const was = fs[name]
      t.mock.method(fs, name, (p, ...rest) => {
        // The sandbox itself asks where a path leads, and is the one that may.
        if (!new Error().stack.includes('isWithin')) looked.push(`${name} ${p}`)
        return was(p, ...rest)
      })
    }
    assert.throws(() => h.moves.assertScannable(h.library.id), /something in moves\.log is outside the sandbox/)
    await assert.rejects(h.moves.move(h.library.id, [ONE]), /something in moves\.log is outside the sandbox/)
    await assert.rejects(h.moves.undo(h.library.id, 'old'), /something in moves\.log is outside the sandbox/)
    t.mock.restoreAll()
    assert.deepEqual(looked.filter(l => l.includes('Real')), [])
    assert.equal(fs.readFileSync(h.at('moves.log'), 'utf8'), line(event))
  }
})

test('sandbox moves: a library that leads outside is not looked at for moves that were cut short', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await shelf(t)
  const line = entry => `${JSON.stringify({ event: 'planned', batchId: 'old', kind: 'folder', timestamp: '2020-01-01T00:00:00.000Z', ...entry })}\n`
  const real = outside(t, { 'moves.log': line({ from: 'Books/Gone', to: 'Real' }), 'Real/keep.m4b': 'theirs' })
  const looked = []
  const watch = () => {
    for (const [on, name] of [[fs, 'lstatSync'], [fs, 'readFileSync'], [fs.promises, 'lstat'], [fs.promises, 'readFile'], [fs.promises, 'access']]) {
      const was = on[name]
      t.mock.method(on, name, (p, ...rest) => { looked.push(`${name} ${p}`); return was.call(on, p, ...rest) })
    }
  }
  // Its log looks through a link inside it, and then it is a link itself.
  linkFolder(real, h.at('link'))
  fs.writeFileSync(h.at('moves.log'), line({ from: 'Books/Gone', to: 'link/Real' }))
  watch()
  await h.moves.settleInterrupted()
  t.mock.restoreAll()
  t.mock.method(console, 'error', () => {})
  assert.equal(fs.readFileSync(h.at('moves.log'), 'utf8'), line({ from: 'Books/Gone', to: 'link/Real' }))
  fs.renameSync(h.root, `${h.root}-away`)
  linkFolder(real, h.root)
  looked.length = 0
  watch()
  await h.moves.settleInterrupted()
  t.mock.restoreAll()
  assert.deepEqual(looked.filter(l => /moves\.log|Real/.test(l)), [], 'the case this is about: its log was never opened')
})

// A film beside its subtitles, as a scan stored them.
function loose(h, sidecars) {
  const root = path.join(h.sandbox.libraries, 'films')
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, 'Heat.mkv'), 'film')
  const { library } = h.moves.addLibrary({ mediaType: 'movies', folder: 'films', name: 'Films' })
  const scanId = scansRepo.start(h.sandbox.db, library.id, { startedAt: new Date().toISOString(), status: 'done', discovered: 1 })
  itemsRepo.insertMany(h.sandbox.db, {
    libraryId: library.id, scanId,
    items: [{
      relPath: 'Heat.mkv', name: 'Heat.mkv', depth: 0, kind: 'file', classification: 'no_folder', externalId: 1,
      metadata: { title: 'Heat', year: 1995 }, confidence: 1, proposedRelPath: path.join('Heat (1995)', 'Heat (1995).mkv'),
      diff: { changed: true, structural: true, cosmetic: false }, structural: true, cosmetic: false,
      issues: [], approved: false, pending: false, extra: { sidecars },
    }],
  })
  return { root, library }
}

test('sandbox moves: a film goes with its subtitles, and comes back with them', async t => {
  const h = await shelf(t)
  const { root, library } = loose(h, ['Heat.srt'])
  fs.writeFileSync(path.join(root, 'Heat.srt'), 'words')
  const { results, batchId } = await h.moves.move(library.id, ['Heat.mkv'])
  assert.deepEqual(results.map(r => [r.status, r.reason]), [['moved', undefined]])
  assert.deepEqual(fs.readdirSync(path.join(root, 'Heat (1995)')).sort(), ['Heat (1995).mkv', 'Heat (1995).srt'])
  await h.moves.undo(library.id, batchId)
  assert.deepEqual(fs.readdirSync(root).sort(), ['Heat.mkv', 'Heat.srt', 'moves.log'])
})

test('sandbox moves: a companion that leads outside is refused', async t => {
  const h = await shelf(t)
  const real = outside(t, { 'keep.srt': 'theirs' })
  const { root, library } = loose(h, [`Heat ${path.sep}..${path.sep}..${path.sep}..${path.sep}..${path.sep}${path.basename(real)}${path.sep}keep.srt`])
  await assert.rejects(h.moves.move(library.id, ['Heat.mkv']), /an item is outside the sandbox/)
  assert.deepEqual(fs.readdirSync(root), ['Heat.mkv'])
})

test('sandbox moves: a companion that is a link outside is refused', { skip: windows }, async t => {
  const h = await shelf(t)
  const { root, library } = loose(h, ['Heat.srt'])
  fs.symlinkSync(path.join(outside(t, { 'keep.srt': 'theirs' }), 'keep.srt'), path.join(root, 'Heat.srt'))
  await assert.rejects(h.moves.move(library.id, ['Heat.mkv']), /an item is outside the sandbox/)
  assert.deepEqual(fs.readdirSync(root).sort(), ['Heat.mkv', 'Heat.srt'])
})

test('sandbox moves: a log that names somewhere outside is not undone', async t => {
  const h = await shelf(t)
  const real = outside(t)
  linkFolder(real, h.at('link'))
  const kept = path.join(real, 'Real')
  const inside = h.at(ONE)
  const { sep } = path
  const doctored = {
    'to-outside': { from: path.join(real, 'Stolen'), to: inside },
    'from-outside': { from: h.at('Taken'), to: kept },
    relative: { from: 'Taken', to: `../../../${path.basename(real)}/Real` },
    'through-link': { from: 'Taken', to: 'link/Real' },
    'into-link': { from: 'link/Stolen', to: ONE.split(sep).join('/') },
    dots: { from: h.at('Taken'), to: `${h.at('link')}${sep}..${sep}${path.basename(real)}${sep}Real` },
    'a-companion': { from: 'link/Stolen', to: ONE.split(sep).join('/'), kind: 'file', group: 'x.mkv' },
    shared: { from: '/Volumes/x/a', to: inside },
  }
  const before = contents(h.root)
  for (const [batchId, entry] of Object.entries(doctored)) {
    const good = { event: 'moved', batchId, from: 'Books/Gone', to: TWO.split(sep).join('/'), kind: entry.kind, group: entry.group, timestamp: new Date().toISOString() }
    const text = [good, { ...good, ...entry }].map(e => `${JSON.stringify(e)}\n`).join('')
    fs.writeFileSync(h.at('moves.log'), text)
    await assert.rejects(h.moves.undo(h.library.id, batchId), /outside the sandbox/, batchId)
    assert.deepEqual(contents(h.root), { ...before, 'moves.log': text }, 'nor is the good half of it')
  }
})

test('sandbox moves: a log that is another file is neither written to nor believed', async t => {
  const h = await shelf(t)
  const real = outside(t, { 'theirs.log': '{"event":"root"}\n' })
  const theirs = path.join(real, 'theirs.log')
  const before = h.files()
  const ways = { 'a hard link': () => fs.linkSync(theirs, h.at('moves.log')), 'a folder': () => fs.mkdirSync(h.at('moves.log')) }
  if (!windows) {
    ways['a link'] = () => fs.symlinkSync(theirs, h.at('moves.log'))
    ways['a link inside'] = () => fs.symlinkSync(h.at(path.join(ONE, 'a.m4b')), h.at('moves.log'))
    ways['a link to nothing'] = () => fs.symlinkSync(path.join(real, 'new.log'), h.at('moves.log'))
  }
  for (const [what, make] of Object.entries(ways)) {
    make()
    await assert.rejects(h.moves.move(h.library.id, [ONE]), /moves\.log is/, what)
    await assert.rejects(h.moves.undo(h.library.id, 'x'), /moves\.log is/, what)
    fs.rmSync(h.at('moves.log'), { recursive: true })
  }
  assert.deepEqual(h.files(), before)
})

// --- while it runs ---------------------------------------------------------------

// Run as the second of two is reached, after everything was checked.
const atSecond = (h, channel, change) => h.events.on((c, data) => { if (c === channel && data.current === 2) change() })

test('sandbox moves: a destination that becomes a link during the batch is not followed', async t => {
  const h = await shelf(t)
  const real = outside(t)
  atSecond(h, 'execute:progress', () => {
    fs.renameSync(h.at('Ann Author'), h.at('Away'))
    linkFolder(real, h.at('Ann Author'))
  })
  const { results } = await h.moves.move(h.library.id, [ONE, TWO])
  assert.deepEqual(results.map(r => r.status), ['moved', 'error'])
  assert.match(results[1].reason, /outside the sandbox/)
  assert.ok(fs.existsSync(h.at(TWO)))
})

test('sandbox moves: a source that becomes a link during the batch is not taken from there', async t => {
  const h = await shelf(t)
  const real = outside(t, { 'Two [B000000002]/a.m4b': 'theirs' })
  atSecond(h, 'execute:progress', () => {
    fs.renameSync(h.at('Books'), h.at('Away'))
    linkFolder(real, h.at('Books'))
  })
  const { results } = await h.moves.move(h.library.id, [ONE, TWO])
  assert.deepEqual(results.map(r => r.status), ['moved', 'error'])
  assert.match(results[1].reason, /outside the sandbox/)
  assert.deepEqual(fs.readdirSync(h.at('Ann Author')), ['One [B000000001]'])
})

test('sandbox moves: an undo does not take from a link made while it runs', async t => {
  const h = await shelf(t)
  const { batchId } = await h.moves.move(h.library.id, [ONE, TWO])
  const real = outside(t, { 'Two [B000000002]/a.m4b': 'theirs' })
  atSecond(h, 'undo:progress', () => {
    fs.renameSync(h.at('Ann Author'), h.at('Away'))
    linkFolder(real, h.at('Ann Author'))
  })
  const results = await h.moves.undo(h.library.id, batchId)
  assert.deepEqual(results.map(r => r.ok), [true, false])
  assert.match(results[1].reason, /outside the sandbox/)
  assert.deepEqual(fs.readdirSync(h.at('Books')), ['One [B000000001]'])
})

test('sandbox moves: a log that becomes another file during the batch is left alone', async t => {
  const h = await shelf(t)
  const theirs = path.join(outside(t, { 'theirs.log': 'theirs\n' }), 'theirs.log')
  atSecond(h, 'execute:progress', () => {
    fs.renameSync(h.at('moves.log'), h.at('away.log'))
    fs.linkSync(theirs, h.at('moves.log'))
  })
  const { results } = await h.moves.move(h.library.id, [ONE, TWO])
  assert.deepEqual(results.map(r => r.status), ['moved', 'moved'])
  assert.match(results[1].journalError, /not an ordinary file/)
})

test('sandbox moves: an undo does not follow a link made while it runs', async t => {
  const h = await shelf(t)
  const { batchId } = await h.moves.move(h.library.id, [ONE, TWO])
  const real = outside(t)
  atSecond(h, 'undo:progress', () => {
    fs.renameSync(h.at('Books'), h.at('Away'))
    linkFolder(real, h.at('Books'))
  })
  const results = await h.moves.undo(h.library.id, batchId)
  assert.deepEqual(results.map(r => r.ok), [true, false])
  assert.match(results[1].reason, /outside the sandbox/)
  assert.ok(fs.existsSync(h.at('Ann Author/Two [B000000002]/a.m4b')))
})

// A scan settles what an earlier batch left open, in the log. Nobody asked for
// anything to be moved, and it is written to all the same.
test('sandbox: a scan of a library that became a link writes nothing to its log', async t => {
  t.mock.method(console, 'error', () => {})
  const h = await shelf(t)
  const old = { batchId: 'old', from: 'Books/Gone', to: 'X/Gone', kind: 'folder', event: 'planned', timestamp: '2020-01-01T00:00:00.000Z' }
  const real = outside(t, { 'moves.log': `${JSON.stringify(old)}\n`, [`${ONE}/a.m4b`]: 'theirs' })
  fs.renameSync(h.root, `${h.root}-away`)
  linkFolder(real, h.root)
  await h.scan()
  assert.match(String(console.error.mock.calls[0].arguments[1]), /outside the sandbox/, 'the case this is about: it tried')
})

test('sandbox: from the first one on, the process writes nowhere else', async t => {
  const real = outside(t)
  const sandbox = openSandbox()
  const [from, to] = [path.join(real, 'Real'), path.join(real, 'Moved')]
  const refused = () => {
    assert.throws(() => disk.rename(from, to), /outside the sandbox/)
    assert.throws(() => disk.makeFolder(to), /outside the sandbox/)
    assert.throws(() => disk.removeFile(path.join(from, 'keep.m4b')), /outside the sandbox/)
    assert.throws(() => disk.removeEmptyFolder(from), /outside the sandbox/)
    assert.throws(() => disk.append(path.join(real, 'moves.log'), 'x'), /outside the sandbox/)
  }
  refused()
  // Either end of a rename is enough to refuse it.
  const inside = path.join(sandbox.libraries, 'a')
  assert.throws(() => disk.rename(from, inside), /outside the sandbox/)
  fs.mkdirSync(inside)
  assert.throws(() => disk.rename(inside, to), /outside the sandbox/)
  assert.equal((await executor.move({ path: from, proposedPath: to }, real, 'b')).status, 'error')
  assert.throws(() => disk.confine(() => true), /already confined/)
  sandbox.close()
  refused()
  assert.throws(() => disk.makeFolder(path.join(sandbox.libraries, 'a')), /outside the sandbox/, 'nor there once it is closed')
})

// --- keys and the network ----------------------------------------------------------

test('sandbox: a TMDB key comes from the environment, and is not left readable', t => {
  t.after(() => { delete process.env.TMDB_API_KEY })
  process.env.TMDB_API_KEY = ' marker-key-0123456789 '
  const dir = leftBehind()
  const sandbox = openSandbox({ dir })
  const root = path.join(sandbox.libraries, 'films')
  fs.mkdirSync(root)
  const { library } = session.addLibrary(sandbox.db, { mediaType: 'movies', rootPath: root })
  assert.ok(Object.values(library.options).includes('marker-key-0123456789'), 'a film library can use it')
  sandbox.close()
  for (const name of fs.readdirSync(path.join(dir, 'profile'))) {
    assert.equal(fs.readFileSync(path.join(dir, 'profile', name)).includes('marker-key'), false, name)
  }
})

test('http: offline, nothing is asked', async t => {
  t.after(() => setOffline(false))
  const get = t.mock.method(require('node:https'), 'get', () => { throw new Error('asked') })
  setOffline(true)
  assert.deepEqual(await getJson('https://provider.test/x'), { error: 'offline' })
  assert.equal(get.mock.callCount(), 0)
  setOffline(false)
  await assert.rejects(getJson('https://provider.test/x'), /asked/)
})

// --- reach ---------------------------------------------------------------------------

test('sandbox: the app cannot reach it, nor confine itself', () => {
  const src = path.join(__dirname, '../src')
  const app = [...new Set(['main/index.js', 'preload/preload.js'].flatMap(entry => reach(path.join(src, entry))))]
  for (const file of ['main/ipc.js', 'main/operations/moves.js', 'main/disk-writes.js']) assert.ok(app.includes(file), file)
  // What lets agents in, and what answers them. `agent-reach.test.js` holds those to theirs.
  assert.deepEqual(app.filter(file => file.startsWith('agent/')).sort(), [
    'agent/endpoint.js', 'agent/genuine.js', 'agent/limits.js', 'agent/listener.js', 'agent/progress.js', 'agent/protocol.js',
    'agent/refs.js', 'agent/server.js', 'agent/shape.js', 'agent/tools/common.js', 'agent/tools/correct.js', 'agent/tools/look.js',
    'agent/tools/suggest.js', 'agent/tools/work.js',
  ])
  assert.ok(reach(path.join(src, 'agent/sandbox-moves.js')).includes('agent/sandbox.js'), 'it would be seen if it were there')

  const confining = fs.readdirSync(src, { recursive: true }).map(file => file.split(path.sep).join('/'))
    .filter(file => /\.(mjs|jsx?)$/.test(file) && /\bconfine\b/.test(fs.readFileSync(path.join(src, file), 'utf8')))
  assert.deepEqual(confining.sort(), ['agent/sandbox.js', 'main/disk-writes.js'])
})

// A call past `disk-writes` is one nothing would stop.
test('sandbox: what moves files does it through disk-writes and nothing else', () => {
  const main = path.join(__dirname, '../src/main')
  const WRITES = /\bfs(?:p|\.promises)?\.(?:write|append|rename|mkdir|rm|unlink|cp|copyFile|truncate|link|symlink|chmod|chown|utimes|open(?!dir))\w*\(/g
  const files = ['executor.js', 'history.js', 'reconcile.js', 'preflight.js', 'scanner.js', 'operations/moves.js', 'operations/scans.js', 'operations/roots.js']
  const found = files.flatMap(file => [...fs.readFileSync(path.join(main, file), 'utf8').matchAll(WRITES)].map(m => `${file} ${m[0]}`))
  assert.deepEqual(found, ['executor.js fs.openSync('], 'which reads the last byte of the log')
})
