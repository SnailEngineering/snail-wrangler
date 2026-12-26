const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('../src/main/http')
http.rateLimiter = () => async () => {}
const { scanned } = require('./support/scanned')
const { withProvider } = require('./support/providers')
const disk = require('../src/main/disk-writes')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
const { createOperations, createEvents } = require('../src/main/operations')
const { moveLogPath } = require('../src/main/executor')

// A film's own files, renamed with its folder, and its cuts put into one folder. TMDB
// is made up here.

const FILMS = [
  { id: 1, title: 'Lantern', release_date: '2001-05-01', imdb_id: 'tt0000001' },
  { id: 2, title: 'Dusk & Dawn', release_date: '1982-03-01', imdb_id: 'tt0000002' },
]
const plain = s => s.toLowerCase().replace('&', 'and')
const tmdb = fn => withProvider((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x')
  const query = searchParams.get('query')
  const send = (body, status = 200) => { res.statusCode = status; res.end(JSON.stringify(body)) }
  if (query) return send({ results: FILMS.filter(f => plain(f.title).includes(plain(query))) })
  const film = FILMS.find(f => pathname.endsWith(`/movie/${f.id}`))
  send(film ?? {}, film ? 200 : 404)
}, async () => {
  http.setOffline(false)
  try { await fn() } finally { http.setOffline(true) }
})

async function films(t, options, files) {
  const h = await scanned(t, 'movies', files, () => {}, { layout: 'jellyfin' })
  h.set = async given => { h.operations.updateLibrary(h.library.id, { options: given }); await h.rescan() }
  h.rescan = async () => { h.scanId = await h.scan() }
  h.tree = () => fs.readdirSync(h.root, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name !== 'moves.log')
    .map(e => path.relative(h.root, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort()
  h.approve = (...only) => {
    for (const item of h.items()) if (item.changed && (!only.length || only.includes(item.relativePath))) h.operations.approveItem(h.scanId, item.path, true)
    return h.operations.getApproved(h.scanId)
  }
  h.move = async (...only) => h.operations.executeProposals({ scanId: h.scanId, approved: h.approve(...only) })
  h.undo = batchId => h.operations.undoBatch(h.library.id, batchId)
  await h.set(options)
  return h
}
const RENAME = { renameFiles: true }
const TOGETHER = { renameFiles: true, cutsTogether: true }
const moved = ({ results }) => assert.ok(results.length && results.every(r => r.status === 'moved'), JSON.stringify(results))
const undone = results => assert.ok(results.length && results.every(r => r.status === 'undone'), JSON.stringify(results))
const settled = h => assert.deepEqual(h.items().filter(i => i.changed).map(i => [i.relativePath, i.proposedRelativePath, i.diff.files]), [])

test('film files: they are left alone unless the library asks for it', t => tmdb(async () => {
  const before = ['Lantern.2001.1080p/lantern.mkv']
  const h = await films(t, {}, before)
  assert.equal(h.items()[0].diff.files, undefined)
  moved(await h.move())
  assert.deepEqual(h.tree(), ['Lantern (2001)/lantern.mkv'])
  await h.set({ cutsTogether: true })
  settled(h)
}))

test('film files: the file, and what is named after it, are renamed with the folder, and all go back', t => tmdb(async () => {
  const before = ['Lantern.2001.1080p/lan.1080p.en.srt', 'Lantern.2001.1080p/lan.1080p.mkv', 'Lantern.2001.1080p/poster.jpg', 'Lantern.2001.1080p/Extras/more.mkv'].sort()
  const h = await films(t, RENAME, before)
  assert.deepEqual(h.items()[0].diff.files, [
    { from: 'lan.1080p.mkv', to: 'Lantern (2001).mkv' }, { from: 'lan.1080p.en.srt', to: 'Lantern (2001).en.srt' }])
  const run = await h.move()
  moved(run)
  const after = ['Lantern (2001)/Extras/more.mkv', 'Lantern (2001)/Lantern (2001).en.srt', 'Lantern (2001)/Lantern (2001).mkv', 'Lantern (2001)/poster.jpg']
  assert.deepEqual(h.tree(), after)
  assert.equal(h.items()[0].films.versions[0].name, 'Lantern (2001).mkv', 'the list follows the disk')
  await h.rescan()
  settled(h)
  undone(await h.undo(run.batchId))
  assert.deepEqual(h.tree(), before)
  await h.rescan()
  assert.equal(h.items()[0].diff.files.length, 2)
}))

test('film files: a folder that is right already keeps its place, and only its file is renamed', t => tmdb(async () => {
  const h = await films(t, RENAME, ['Lantern (2001)/x.mkv'])
  assert.deepEqual(h.items()[0].issues.map(i => i.code), ['file_names'])
  const run = await h.move()
  moved(run)
  assert.deepEqual(h.tree(), ['Lantern (2001)/Lantern (2001).mkv'])
  assert.equal(h.items().length, 1)
  await h.rescan()
  settled(h)
  undone(await h.undo(run.batchId))
  assert.deepEqual(h.tree(), ['Lantern (2001)/x.mkv'])
  assert.deepEqual(h.items().map(i => [i.relativePath, i.issues[0].code]), [['Lantern (2001)', 'stale']])
}))

test('film files: a cut that only the file names is kept, and a film in parts stays in order', t => tmdb(async () => {
  const h = await films(t, RENAME, ['Lantern (2001)/lantern.extended.mkv', 'Dusk and Dawn (1982)/dd cd1.avi', 'Dusk and Dawn (1982)/dd cd2.avi'])
  const run = await h.move()
  moved(run)
  assert.deepEqual(h.tree(), ['Dusk & Dawn (1982)/Dusk & Dawn (1982) - cd1.avi', 'Dusk & Dawn (1982)/Dusk & Dawn (1982) - cd2.avi', 'Lantern (2001) - Extended/Lantern (2001) - Extended.mkv'])
  await h.rescan()
  settled(h)
}))

test('film files: files that cannot be told apart keep their names', t => tmdb(async () => {
  const h = await films(t, RENAME, ['Lantern.2001/lantern.1080p.mkv', 'Lantern.2001/lantern.720p.mkv'])
  const [item] = h.items()
  assert.equal(item.diff.files, undefined)
  assert.ok(item.issues.some(i => i.code === 'files_unclear'))
  moved(await h.move())
  assert.deepEqual(h.tree(), ['Lantern (2001)/lantern.1080p.mkv', 'Lantern (2001)/lantern.720p.mkv'])
}))

test('film files: one that changed since the scan is not touched', t => tmdb(async () => {
  const h = await films(t, RENAME, ['Lantern.2001/a.mkv'])
  fs.writeFileSync(h.at('Lantern.2001/a.srt'), 'x')
  const { results } = await h.move()
  assert.match(results[0].reason, /changed since the scan/)
  assert.deepEqual(h.tree(), ['Lantern.2001/a.mkv', 'Lantern.2001/a.srt'])
}))

test('film files: where one rename fails, everything is back where it was', t => tmdb(async () => {
  const before = ['Lantern.2001/a.mkv', 'Lantern.2001/a.srt']
  const h = await films(t, RENAME, before)
  const { rename } = disk
  let n = 0
  disk.rename = (...args) => { if (++n === 3) throw new Error('the share went away'); return rename(...args) }
  let run
  try { run = await h.move() } finally { disk.rename = rename }
  assert.equal(run.results[0].status, 'error')
  assert.deepEqual(h.tree(), before)
  assert.deepEqual(h.operations.planUndo(h.library.id, run.batchId), [])
}))

test('film files: an approval is of the file names too', t => tmdb(async () => {
  const h = await films(t, {}, ['Lantern.2001/a.mkv'])
  assert.equal(h.approve().length, 1)
  await h.rescan()
  assert.equal(h.operations.getApproved(h.scanId).length, 1)
  await h.set(RENAME)
  assert.equal(h.operations.getApproved(h.scanId).length, 0, 'nobody has seen these')
  h.approve()
  await h.rescan()
  assert.equal(h.operations.getApproved(h.scanId).length, 1)
}))

const TWO = ['Lantern (2001) {edition-Extended}/ext.mkv', 'Lantern (2001) {edition-Extended}/ext.srt', 'Lantern.2001.1080p/film.mkv', 'Lantern.2001.1080p/poster.jpg']
const JOINED = ['Lantern (2001)/Lantern (2001) - Extended.mkv', 'Lantern (2001)/Lantern (2001) - Extended.srt', 'Lantern (2001)/Lantern (2001).mkv', 'Lantern (2001)/poster.jpg']

test('film cuts: two folders become one, are right there, and come apart again', t => tmdb(async () => {
  const h = await films(t, TOGETHER, TWO)
  assert.equal(h.operations.getDuplicates(h.scanId).length, 0)
  const run = await h.move()
  moved(run)
  assert.deepEqual(h.tree(), JOINED)
  assert.deepEqual(fs.readdirSync(h.root).sort(), ['Lantern (2001)', 'moves.log'])
  assert.deepEqual(h.items().map(i => i.relativePath), ['Lantern (2001)'])
  await h.rescan()
  settled(h)
  undone(await h.undo(run.batchId))
  assert.deepEqual(h.tree(), TWO)
  await h.rescan()
  assert.equal(h.items().length, 2)
}))

test('film cuts: one put in later has to come out before the folder goes back', t => tmdb(async () => {
  const h = await films(t, TOGETHER, TWO)
  const first = await h.move('Lantern.2001.1080p')
  moved(first)
  await h.rescan()
  const second = await h.move()
  moved(second)
  assert.deepEqual(h.tree(), JOINED)
  const [refused] = await h.undo(first.batchId)
  assert.match(refused.reason, /put into it later/)
  assert.deepEqual(h.tree(), JOINED)
  undone(await h.undo(second.batchId))
  undone(await h.undo(first.batchId))
  assert.deepEqual(h.tree(), TWO)
}))

test('film cuts: nothing is put over a file of the other one, nor two that are the same cut', t => tmdb(async () => {
  const both = [...TWO, 'Lantern (2001) {edition-Extended}/poster.jpg'].sort()
  const h = await films(t, TOGETHER, both)
  const { results } = await h.move()
  assert.deepEqual(results.map(r => r.status).sort(), ['error', 'moved'])
  assert.match(results.find(r => r.status === 'error').reason, /poster\.jpg of its own/)
  assert.equal(h.tree().length, both.length)
}))

// Runs something the app does not live through: it is gone as the nth rename is asked for,
// and what comes after has the disk, and the database as it was just then.
async function dying(t, h, at, run) {
  const { rename, append } = disk
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-died-')), 'a.db')
  let n = 0
  const dead = () => { throw new Error('gone') }
  disk.rename = (...args) => {
    if (++n < at) return rename(...args)
    h.db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`)
    disk.append = dead
    disk.rename = dead
    return dead()
  }
  try { await run() } catch { /* nobody is there to hear of it */ } finally { Object.assign(disk, { rename, append }) }
  if (!fs.existsSync(copy)) return null
  const db = open(copy)
  t.after(() => db.close())
  return createOperations({ db, work: createDiskWork(), host: {}, events: createEvents() })
}
const log = h => fs.readFileSync(moveLogPath(h.root), 'utf8')

test('film cuts: a batch the app died in is settled from the disk, and can be undone', t => tmdb(async () => {
  for (const at of [1, 2, 3, 4, 5]) {
    const h = await films(t, TOGETHER, TWO)
    const next = await dying(t, h, at, () => h.move())
    const tree = h.tree()
    const [batch] = next.listHistory(h.library.id)
    assert.ok(!batch.counts.planned, `nothing is left open after ${at}: ${log(h)}`)
    assert.deepEqual(h.tree(), tree, 'settling only looks')
    if (batch.undoable) undone(await next.undoBatch(h.library.id, batch.batchId))
    assert.deepEqual(h.tree(), TWO, `everything is home after ${at}: ${log(h)}`)
  }
}))

test('film cuts: an undo the app died in can be finished', t => tmdb(async () => {
  for (const at of [1, 2, 3, 4, 5]) {
    const h = await films(t, TOGETHER, TWO)
    const { batchId } = await h.move()
    const next = await dying(t, h, at, () => h.undo(batchId))
    const batch = next.listHistory(h.library.id).find(b => b.batchId === batchId)
    if (batch.undoable) undone(await next.undoBatch(h.library.id, batchId))
    assert.deepEqual(h.tree(), TWO, `everything is home after ${at}: ${log(h)}`)
  }
}))

test('film files: a lone file that says it is another film keeps its name', t => tmdb(async () => {
  const h = await films(t, RENAME, ['Lantern (2001)/Dusk and Dawn (1982).mkv', 'Lantern (2001)/Dusk and Dawn (1982).en.srt'])
  assert.equal(h.items()[0].diff.files, undefined)
  assert.ok(h.items()[0].issues.some(i => i.code === 'files_unclear'))
  // By its year alone, or its name alone, it is this one.
  for (const name of ['Lantern (2002).mkv', 'lan.1080p.mkv', 'Something (2001).mkv']) {
    const other = await films(t, RENAME, [`Lantern (2001)/${name}`])
    assert.equal(other.items()[0].diff.files?.length, 1, name)
  }
}))

test('film files: what a NAS keeps in every folder is no reason not to join two cuts', t => tmdb(async () => {
  for (const both of [true, false]) {
    const cut = "Lantern (2001) - Director's Cut"
    const h = await films(t, TOGETHER, ['Lantern (2001)/Lantern (2001).mkv', ...(both ? ['Lantern (2001)/@eaDir/a.jpg'] : []), `${cut}/${cut}.mkv`, `${cut}/@eaDir/b.jpg`])
    const before = h.tree()
    const run = await h.move()
    moved(run)
    assert.deepEqual(h.tree(), [`${cut}/@eaDir/b.jpg`, ...(both ? ['Lantern (2001)/@eaDir/a.jpg'] : []), `Lantern (2001)/${cut}.mkv`, 'Lantern (2001)/Lantern (2001).mkv'].sort())
    await h.rescan()
    settled(h)
    undone(await h.undo(run.batchId))
    assert.deepEqual(h.tree(), before)
  }
}))
