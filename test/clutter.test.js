const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createOperations, createEvents } = require('../src/main/operations')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
const { isOsJunk, findJunk } = require('../src/main/os-junk')
const { setOffline } = require('../src/main/http')

setOffline(true)

const temp = name => fs.mkdtempSync(path.join(os.tmpdir(), `sw-clutter-${name}-`))
const DOUBLE = Buffer.from([0, 5, 0x16, 7, 0, 2, 0, 0])
const native = rel => rel.split('/').join(path.sep)

function put(root, files) {
  for (const [rel, contents] of Object.entries(files)) {
    const at = path.join(root, native(rel))
    fs.mkdirSync(path.dirname(at), { recursive: true })
    fs.writeFileSync(at, contents)
  }
}
const left = root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory())
  .map(e => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort()

function library(t, files, mediaType = 'audiobooks') {
  const db = open(path.join(temp('db'), 'a.db'))
  t.after(() => { if (db.isOpen) db.close() })
  const work = createDiskWork()
  const events = createEvents()
  const operations = createOperations({ db, work, host: {}, events })
  const root = temp('root')
  put(root, files)
  const { library } = operations.addLibrary({ mediaType, rootPath: root, name: 'Shelf', options: {} })
  return { db, work, events, operations, root, id: library.id }
}

const KEPT = {
  'Ann/Book/a.m4b': 'audio', 'Ann/Book/cover.jpg': 'art', 'Ann/Book/._mine.m4b': 'a name of my own',
  'Ann/Book/thumbs.db.txt': 'x', 'Ann/Book/My desktop.ini': 'x', '.hidden/.DS_Store': 'x', '@eaDir/Thumbs.db': 'x',
}
const JUNK = {
  '.DS_Store': '12345', 'Ann/Book/.DS_Store': '1', 'Ann/Book/._a.m4b': DOUBLE, 'Ann/Book/._empty': '',
  'Ann/Thumbs.db': '123', 'Ann/Book/deep/er/and/deep/er/still/Desktop.ini': '1',
}

test('clutter: names that an OS makes, and names that only look like one', () => {
  for (const name of ['.DS_Store', 'Thumbs.db', 'thumbs.db', 'ehthumbs.db', 'Desktop.ini', '.localized', '._x.mp3']) assert.ok(isOsJunk(name), name)
  for (const name of ['folder.jpg', '.nfo', '...And Justice for All.mp3', 'Thumbs.db.mp3', 'moves.log', '_x', 'a._b']) assert.ok(!isOsJunk(name), name)
})

test('clutter: finds it at any depth and inside a book, and deletes that and nothing else', async t => {
  const h = library(t, { ...KEPT, ...JUNK })
  const before = left(h.root)
  const found = await h.operations.findClutter(h.id)
  assert.deepEqual(found.files.map(f => f.split(path.sep).join('/')).sort(), Object.keys(JUNK).sort())
  assert.deepEqual([found.count, found.bytes, found.unread], [6, 18, 0])
  assert.deepEqual(found.kinds.map(k => [k.name, k.count]).sort(), [['._*', 2], ['.ds_store', 2], ['desktop.ini', 1], ['thumbs.db', 1]])
  assert.deepEqual(left(h.root), before, 'looking changes nothing')

  const result = await h.operations.deleteClutter(h.id, found.token)
  assert.deepEqual(result, { deleted: 6, bytes: 18, gone: 0, failed: [], stopped: false })
  assert.deepEqual(left(h.root), Object.keys(KEPT).sort())
  assert.equal((await h.operations.findClutter(h.id)).count, 0)
})

test('clutter: only what was listed goes, and a list is good for one go', async t => {
  const h = library(t, JUNK)
  await assert.rejects(h.operations.deleteClutter(h.id, undefined), /Nothing was deleted/)
  const first = await h.operations.findClutter(h.id)
  const second = await h.operations.findClutter(h.id)
  await assert.rejects(h.operations.deleteClutter(h.id, first.token), /out of date/)
  assert.equal(left(h.root).length, 6)

  put(h.root, { 'New/.DS_Store': 'later' })
  await h.operations.deleteClutter(h.id, second.token)
  assert.deepEqual(left(h.root), ['New/.DS_Store'])
  await assert.rejects(h.operations.deleteClutter(h.id, second.token), /out of date/)
})

test('clutter: a file that became something else since it was listed is left alone', async t => {
  const h = library(t, { 'A/._x': DOUBLE, 'A/.DS_Store': '1', 'B/.DS_Store': '1' })
  const { token } = await h.operations.findClutter(h.id)
  fs.writeFileSync(path.join(h.root, 'A', '._x'), 'mine now')
  fs.rmSync(path.join(h.root, 'A', '.DS_Store'))
  fs.mkdirSync(path.join(h.root, 'A', '.DS_Store'))
  fs.rmSync(path.join(h.root, 'B', '.DS_Store'))
  assert.deepEqual(await h.operations.deleteClutter(h.id, token), { deleted: 0, bytes: 0, gone: 3, failed: [], stopped: false })
  assert.equal(fs.readFileSync(path.join(h.root, 'A', '._x'), 'utf8'), 'mine now')
})

test('clutter: a link is not followed, when looking or when deleting', { skip: process.platform === 'win32' }, async t => {
  const elsewhere = temp('elsewhere')
  put(elsewhere, { '.DS_Store': 'not in the library' })
  const h = library(t, { 'A/.DS_Store': '1' })
  fs.symlinkSync(elsewhere, path.join(h.root, 'Link'))
  fs.symlinkSync(path.join(elsewhere, '.DS_Store'), path.join(h.root, 'Thumbs.db'))
  const { token, files } = await h.operations.findClutter(h.id)
  assert.deepEqual(files, [path.join('A', '.DS_Store')])
  fs.rmSync(path.join(h.root, 'A'), { recursive: true })
  fs.symlinkSync(elsewhere, path.join(h.root, 'A'))
  assert.equal((await h.operations.deleteClutter(h.id, token)).deleted, 0)
  assert.deepEqual(left(elsewhere), ['.DS_Store'])
})

test('clutter: not while something is being moved, and it can be stopped by quitting', async t => {
  const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`${String(i).padStart(2, '0')}/.DS_Store`, '1']))
  const h = library(t, many)
  const { token } = await h.operations.findClutter(h.id)
  let finish
  const moving = h.work.run({ libraryId: h.id, libraryName: 'Shelf', kind: 'move' }, () => new Promise(resolve => { finish = resolve }))
  await assert.rejects(h.operations.deleteClutter(h.id, token), /still being changed by a move/)
  await assert.rejects(h.operations.findClutter(h.id), /still being changed/)
  finish()
  await moving

  h.events.on((channel, sent) => { if (channel === 'clutter:progress' && sent.phase === 'deleting') h.work.stop() })
  const cleaning = h.operations.deleteClutter(h.id, token)
  await assert.rejects(h.operations.scanLibrary(h.id), /still being changed by a clean-up/)
  const result = await cleaning
  assert.deepEqual([result.deleted, result.stopped, left(h.root).length], [25, true, 55])
})

test('clutter: not while the library is being scanned, and the list is still good afterwards', async t => {
  const h = library(t, { 'Ann/Book/a.m4b': 'x', 'Ann/.DS_Store': '1' })
  const { token } = await h.operations.findClutter(h.id)
  const scan = h.operations.scanLibrary(h.id)
  await assert.rejects(h.operations.deleteClutter(h.id, token), /being scanned/)
  await scan
  assert.equal((await h.operations.deleteClutter(h.id, token)).deleted, 1)
})

test('clutter: a newer look, or leaving, ends the one before it', async t => {
  const h = library(t, JUNK)
  const [first, second] = await Promise.all([h.operations.findClutter(h.id), h.operations.findClutter(h.id)])
  assert.equal(first, null)
  assert.equal(second.count, 6)
  const third = h.operations.findClutter(h.id)
  h.operations.stopFindingClutter(h.id)
  assert.equal(await third, null)
})

test('clutter: a library that is not there is not a tidy one', async t => {
  const h = library(t, {})
  fs.rmSync(h.root, { recursive: true })
  await assert.rejects(h.operations.findClutter(h.id), /could not be read \(ENOENT\).*mounted/)
  await assert.rejects(findJunk(h.root))
})
