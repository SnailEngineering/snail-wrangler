const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PassThrough } = require('node:stream')
const { createOperations, createEvents } = require('../src/main/operations')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
const http = require('../src/main/http')
const disk = require('../src/main/disk-writes')
const cacheRepo = require('../src/main/db/repo/cache')
const { openSandbox } = require('../src/agent/sandbox')
const { createSandboxMoves } = require('../src/agent/sandbox-moves')
const { createAgentServer } = require('../src/agent/server')
const { MAX_RESULT } = require('../src/agent/shape')
const { connect } = require('./support/mcp')

http.setOffline(true)
delete process.env.TMDB_API_KEY

const native = rel => rel.split('/').join(path.sep)
const ONE = 'Books/One [B000000001]'
const TWO = 'Books/Two [B000000002]'
const book = (asin, title) => ({ asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus' })

// A sandbox with a library of books in it, each a folder named for its ASIN, that
// has been scanned, and a client.
async function shelf(t, folders = [ONE, TWO]) {
  const sandbox = openSandbox()
  t.after(() => sandbox.close())
  const events = createEvents()
  const work = createDiskWork()
  const operations = createOperations({ db: sandbox.db, work, host: {}, events })
  const root = path.join(sandbox.libraries, 'shelf')
  const cache = cacheRepo.forProvider(sandbox.db, 'audnexus')
  const put = folder => {
    const [, title, asin] = /([^/]+) \[(\w+)\]$/.exec(folder)
    cache.setById(asin, { metadata: book(asin, title) })
    fs.mkdirSync(path.join(root, folder), { recursive: true })
    fs.writeFileSync(path.join(root, folder, 'a.m4b'), folder)
  }
  folders.forEach(put)
  const moves = createSandboxMoves(operations, sandbox)
  const { library } = moves.addLibrary({ mediaType: 'audiobooks', folder: 'shelf', name: 'Shelf' })
  const [input, output] = [new PassThrough(), new PassThrough()]
  const server = createAgentServer({ operations, events, sandboxMoves: moves })
  const handle = server.connect({ input, output })
  t.after(() => { server.close(); return handle.close() })
  const client = connect({ send: input, receive: output })
  await client.open()

  const id = library.id
  const h = { ...client, sandbox, operations, events, work, root, id, put, moves }
  h.at = rel => path.join(root, native(rel))
  h.scan = async () => {
    const done = new Promise(resolve => { const stop = events.on(channel => { if (channel === 'metadata:done') { stop(); resolve() } }) })
    await client.ask('start_scan', { library_id: id })
    await done
  }
  h.items = async () => (await client.ask('find_items', { library_id: id, limit: 50 })).items
  h.item = async name => (await h.items()).find(item => item.path.includes(name)).item
  h.move = items => client.ask('move_items', { library_id: id, items })
  h.undo = batchId => client.ask('undo_batch', { library_id: id, batch_id: batchId })
  h.approved = () => operations.getApproved(operations.getScan(id).scanId).length
  h.refused = async (tool, args, why) => {
    const result = await client.call(tool, args)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.match(result.content[0].text, why)
    return result.content[0].text
  }
  await h.scan()
  return h
}

test('move: what is named is moved, with the reference to use from then on', async t => {
  const h = await shelf(t)
  const one = await h.item('One')
  const { note, ...moved } = await h.move([one])
  assert.match(note, /start them again, without a cursor/)
  const [{ item }] = moved.results
  assert.notEqual(item, one)
  assert.match(moved.batch_id, /^[\w-]+$/)
  assert.deepEqual(moved, {
    library_id: h.id, batch_id: moved.batch_id, moved: 1, refused: 0, skipped: 0,
    results: [{ given: one, item, status: 'moved', reason: null, path: native('Ann Author/One [B000000001]') }],
    paths_left_out: false, left_out: 0,
  })
  assert.ok(fs.existsSync(h.at(`${moved.results[0].path}/a.m4b`)) && fs.existsSync(h.at(TWO)))
  assert.equal((await h.ask('explain_item', { item })).standing, 'correct')
  await h.refused('explain_item', { item: one }, /library has changed/)
  assert.deepEqual((await h.move([item])).results.map(r => [r.status, r.reason]), [['skipped', 'no move is proposed for it']])
  assert.deepEqual((await h.move([one])).results.map(r => [r.item, r.status, r.reason]), [[null, 'refused', 'The library has changed. Find the item again.']])

  const undone = await h.undo(moved.batch_id)
  assert.match(undone.note, /without a cursor.*Scan the library again/)
  assert.deepEqual([undone.put_back, undone.not_put_back], [1, 0])
  assert.deepEqual(undone.results, [{ item: one, status: 'put_back', reason: null, path: native(ONE) }])
  assert.equal(fs.readFileSync(h.at(`${ONE}/a.m4b`), 'utf8'), ONE)
})

test('move: every item is answered for, and none of them stays approved', async t => {
  const h = await shelf(t, [ONE, TWO, 'Books/Three [B000000003]', 'Books/Four [B000000004]', 'Ann Author/Five [B000000005]'])
  const refs = Object.fromEntries((await h.items()).map(item => [/(\w+) \[/.exec(item.path)[1], item.item]))
  const { scanId } = h.operations.getScan(h.id)
  fs.mkdirSync(h.at('Ann Author/Two [B000000002]'))
  fs.rmSync(h.at('Books/Three [B000000003]'), { recursive: true })
  h.operations.approveItem(scanId, h.at('Books/Four [B000000004]'), true)

  const other = path.join(h.sandbox.libraries, 'other')
  fs.mkdirSync(other)
  const wrong = refs.One.replace(/.$/, c => (c === '0' ? '1' : '0'))
  const { moved, refused, skipped, results } = await h.move([refs.One, refs.Two, refs.One, refs.Three, wrong, refs.Five, `0${refs.One}`])
  assert.deepEqual([moved, refused, skipped], [1, 3, 1])
  assert.deepEqual(results.map(r => [r.given, r.status, r.reason]), [
    [refs.One, 'moved', null],
    [refs.Two, 'refused', 'destination already exists'],
    [refs.Three, 'refused', 'source no longer exists'],
    [wrong, 'refused', 'The library has changed. Find the item again.'],
    [refs.Five, 'skipped', 'no move is proposed for it'],
  ])
  assert.equal(results[1].item, refs.Two, 'one that stayed is still called the same')
  assert.ok(fs.existsSync(h.at('Books/Four [B000000004]')), 'nobody named this one')
  assert.deepEqual(h.operations.getApproved(scanId).map(item => item.relativePath), [native('Books/Four [B000000004]')], 'which was approved before, and is')
})

test('move: what the window would not offer is not moved', async t => {
  const h = await shelf(t, [ONE, 'Other/One [B000000001]', TWO])
  const items = await h.items()
  const spare = items.find(item => item.standing === 'duplicate')
  const kept = items.find(item => item.path.includes('One') && item !== spare)
  const { results } = await h.move([spare.item, kept.item])
  assert.deepEqual(results.map(r => r.status), ['refused', 'moved'])
  assert.match(results[0].reason, /list_duplicates/)
  assert.ok(fs.existsSync(h.at(spare.path)))

  h.operations.ignoreItem(h.operations.getScan(h.id).scanId, h.at(TWO), true)
  assert.deepEqual((await h.move([await h.item('Two')])).results.map(r => r.reason), ['it was set aside'])
  assert.equal(fs.existsSync(h.at(TWO)), true)
})

test('move: an item of another library is refused', async t => {
  const h = await shelf(t)
  fs.mkdirSync(path.join(h.sandbox.libraries, 'other'))
  const { library_id: other } = await h.ask('create_library', { media_type: 'audiobooks', folder: 'other' })
  const item = await h.item('One')
  await h.refused('move_items', { library_id: other, items: [item] }, /not been scanned yet/)
  fs.mkdirSync(path.join(h.sandbox.libraries, 'other', 'Six [B000000006]'))
  fs.writeFileSync(path.join(h.sandbox.libraries, 'other', 'Six [B000000006]', 'a.m4b'), 'x')
  await h.ask('start_scan', { library_id: other })
  while ((await h.ask('scan_progress', { library_id: other })).phase !== 'done') await new Promise(resolve => setTimeout(resolve, 5))
  const { results, batch_id: batchId } = await h.ask('move_items', { library_id: other, items: [item] })
  assert.deepEqual([results[0].status, results[0].reason, batchId], ['refused', 'It is in another library.', null])
  assert.ok(fs.existsSync(h.at(ONE)))
})

test('move: what the tools do not take is refused, and nothing moves', async t => {
  const h = await shelf(t)
  const item = await h.item('One')
  for (const args of [
    {}, { library_id: h.id }, { items: [item] }, { library_id: h.id, items: [] }, { library_id: h.id, items: item },
    { library_id: h.id, items: [native(ONE)] }, { library_id: h.id, items: ['*'] }, { library_id: h.id, items: Array(201).fill(item) },
    { library_id: h.id, items: [item], all: true },
  ]) assert.equal((await h.call('move_items', args)).isError, true, JSON.stringify(args).slice(0, 100))
  await h.refused('move_items', { library_id: 99, items: [item] }, /no such library/)
  await h.refused('undo_batch', { library_id: 99, batch_id: 'x' }, /no such library/)
  await h.refused('undo_batch', { library_id: h.id, batch_id: '../moves.log' }, /nothing to undo in that batch\.$/)
  assert.equal(fs.existsSync(h.at('moves.log')), false)
  assert.ok(fs.existsSync(h.at(ONE)))
})

test('undo: twice is harmless, and what cannot be put back says why', async t => {
  const h = await shelf(t)
  const { batch_id: batchId } = await h.move([await h.item('One'), await h.item('Two')])
  // Something else has taken its place since.
  fs.mkdirSync(h.at(ONE), { recursive: true })
  const { put_back: back, not_put_back: not, results } = await h.undo(batchId)
  assert.deepEqual([back, not], [1, 1])
  assert.deepEqual(results.map(r => [r.status, r.reason, r.path]), [
    ['not_put_back', 'original location is occupied', native('Ann Author/One [B000000001]')], ['put_back', null, native(TWO)],
  ])
  assert.deepEqual(results.map(r => r.item), [await h.item('One'), await h.item('Two')])

  fs.rmdirSync(h.at(ONE))
  assert.deepEqual((await h.undo(batchId)).results.map(r => [r.status, r.path]), [['put_back', native(ONE)]], 'only what was left')
  const log = fs.readFileSync(h.at('moves.log'), 'utf8')
  await h.refused('undo_batch', { library_id: h.id, batch_id: batchId }, /^There is nothing to undo in that batch\.$/)
  assert.equal(fs.readFileSync(h.at('moves.log'), 'utf8'), log)
  assert.deepEqual([ONE, TWO].map(p => fs.readFileSync(h.at(`${p}/a.m4b`), 'utf8')), [ONE, TWO])
})

test('undo: what has moved on since is not said to be where the batch left it', async t => {
  const h = await shelf(t, [ONE])
  const { batch_id: first } = await h.move([await h.item('One')])
  await h.scan()
  const { scanId } = h.operations.getScan(h.id)
  h.operations.rebuildProposal({ scanId, itemPath: h.at('Ann Author/One [B000000001]'), overrides: { author: 'Bea Writer' } })
  await h.move([await h.item('One')])
  assert.ok(fs.existsSync(h.at('Bea Writer/One [B000000001]')))
  assert.deepEqual((await h.undo(first)).results, [{ item: null, status: 'not_put_back', reason: 'folder no longer at recorded location', path: null }])
})

test('undo: a move that moves.log missed is undone the first time it is asked for', async t => {
  const h = await shelf(t, [ONE])
  const item = await h.item('One')
  const { append } = disk
  let writes = 0
  t.mock.method(disk, 'append', (...args) => { if (++writes > 1) throw new Error('no room'); append(...args) })
  const { batch_id: batchId, results } = await h.move([item])
  t.mock.restoreAll()
  assert.deepEqual([results[0].status, results[0].reason], ['moved', 'moves.log could not be written: no room'])
  assert.equal((await h.undo(batchId)).put_back, 1)
  assert.ok(fs.existsSync(h.at(ONE)))
})

// The film goes, its subtitles do not, and the film will not come back.
test('move: a film that is parted from its subtitles is not said to be where it was', async t => {
  const h = await shelf(t)
  const root = path.join(h.sandbox.libraries, 'films')
  fs.mkdirSync(root)
  for (const name of ['Lantern.2001.mkv', 'Lantern.2001.srt']) fs.writeFileSync(path.join(root, name), name)
  cacheRepo.forProvider(h.sandbox.db, 'tmdb').setBySearch('Lantern', '2001', {
    metadata: { tmdbId: '1', imdbId: null, title: 'Lantern', originalTitle: 'Lantern', year: '2001', directors: [], coverUrl: null, source: 'tmdb' }, matchScore: 1,
  })
  process.env.TMDB_API_KEY = 'none'
  t.after(() => { delete process.env.TMDB_API_KEY })
  const { library: { id } } = h.moves.addLibrary({ mediaType: 'movies', folder: 'films', options: { foldFlatFiles: true, tmdbApiKey: 'none' } })
  await h.ask('start_scan', { library_id: id })
  while ((await h.ask('scan_progress', { library_id: id })).phase !== 'done') await new Promise(resolve => setTimeout(resolve, 5))
  const { items: [film] } = await h.ask('find_items', { library_id: id })
  const { rename } = disk
  let renames = 0
  t.mock.method(disk, 'rename', (...args) => { if (++renames > 1) throw new Error('the share went away'); rename(...args) })
  const { moved, results: [result], batch_id: batchId } = await h.ask('move_items', { library_id: id, items: [film.item] })
  t.mock.restoreAll()
  assert.deepEqual([moved, result.status, result.path], [1, 'moved', native('Lantern (2001)/Lantern (2001).mkv')])
  assert.match(result.reason, /^the share went away; its files are not all in one place now/)
  assert.equal((await h.ask('explain_item', { item: result.item })).path, result.path)
  assert.equal((await h.ask('undo_batch', { library_id: id, batch_id: batchId })).put_back, 1)
  assert.deepEqual(fs.readdirSync(root).sort(), ['Lantern.2001.mkv', 'Lantern.2001.srt', 'moves.log'])
})

test('undo: a batch nobody was told of is named by the refusal', async t => {
  const h = await shelf(t)
  const { batch_id: first } = await h.move([await h.item('One')])
  await new Promise(resolve => setTimeout(resolve, 2))
  const { batch_id: second } = await h.move([await h.item('Two')])
  await h.refused('undo_batch', { library_id: h.id, batch_id: 'lost' }, new RegExp(`the newest first: ${second}, ${first}\\.$`))
})

test('move: a library that is being changed refuses a scan, a move and an undo', async t => {
  const h = await shelf(t)
  const [one, two] = [await h.item('One'), await h.item('Two')]
  const answers = await Promise.all([
    h.call('move_items', { library_id: h.id, items: [one] }), h.call('move_items', { library_id: h.id, items: [two] }),
    h.call('start_scan', { library_id: h.id }),
  ])
  assert.deepEqual(answers.map(a => !!a.isError), [false, true, true])
  for (const { content: [{ text }] } of answers.slice(1)) assert.match(text, /still being changed/)
  assert.equal(h.approved(), 0)
  assert.ok(fs.existsSync(h.at(TWO)))
})

// 200 of the longest names there can be, in characters that take four bytes each.
test('move: two hundred items with long paths fit in an answer, each of them there', async t => {
  const wide = n => `${String(n).padStart(3, '0')}${'\u{20000}'.repeat(55)}`
  const names = Array.from({ length: 200 }, (_, n) => `${wide(n)}/${wide(n)} [B${String(n).padStart(9, '0')}]`)
  const h = await shelf(t, names)
  const refs = []
  for (let cursor; cursor !== null;) {
    const page = await h.ask('find_items', { library_id: h.id, limit: 50, ...(cursor ? { cursor } : {}) })
    refs.push(...page.items.map(item => item.item))
    cursor = page.next_cursor
  }
  assert.equal(refs.length, 200)
  const fits = async (tool, args) => {
    const result = await h.call(tool, args)
    assert.ok(!result.isError, result.content[0].text)
    assert.ok(Buffer.byteLength(result.content[0].text) <= MAX_RESULT)
    return result.structuredContent
  }
  // Each refused for a reason with its own long name in it.
  const executing = h.operations.executeProposals
  h.operations.executeProposals = async ({ approved }) =>
    ({ batchId: null, results: approved.map(p => ({ from: p.path, to: p.proposedPath, status: 'error', reason: `destination already exists: ${path.basename(p.path)}` })) })
  const refused = await fits('move_items', { library_id: h.id, items: refs })
  h.operations.executeProposals = executing
  assert.equal(refused.refused, 200)
  assert.deepEqual(refused.results.map(r => r.given), refs)
  assert.ok(refused.results.every(r => r.reason.startsWith('destination')))

  const moved = await fits('move_items', { library_id: h.id, items: refs })
  assert.deepEqual([moved.moved, moved.results.length, moved.left_out, moved.paths_left_out], [200, 200, 0, true])
  assert.deepEqual(moved.results.map(r => r.given), refs)
  assert.equal((await h.ask('explain_item', { item: moved.results[199].item })).standing, 'correct')
  const undone = await fits('undo_batch', { library_id: h.id, batch_id: moved.batch_id })
  assert.deepEqual([undone.put_back, undone.results.length, undone.left_out], [200, 200, 0])
  assert.ok(names.every(name => fs.readFileSync(h.at(`${name}/a.m4b`), 'utf8') === name))
})

test('move: what a path has in it comes out cleaned', async t => {
  const h = await shelf(t, [`Books\u202e\u200b/One [B000000001]`])
  const { batch_id: batchId } = await h.move([await h.item('One')])
  fs.mkdirSync(h.at(`Books\u202e\u200b/One [B000000001]`), { recursive: true })
  await h.undo(batchId)
  assert.ok(!/[\u202e\u200b]|\\u20/.test(h.lines.join('')))
  assert.ok(!JSON.stringify(await h.call('undo_batch', { library_id: h.id, batch_id: 'x\u202e' })).includes('\u202e'))
})

test('move: only a sandbox\'s own moves are taken for them', async t => {
  const h = await shelf(t)
  const { operations, events, moves } = h
  const like = { ...moves }
  for (const fake of [like, Object.create(moves), new Proxy(moves, {}), Object.freeze(like), {}, true, 'x', false, 0]) {
    assert.throws(() => createAgentServer({ operations, events, sandboxMoves: fake }), /did not come from one/)
  }
  // Nor is a real one, beside the operations of another database.
  const db = open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-move-db-')), 'a.db'))
  t.after(() => db.close())
  const others = createOperations({ db, work: createDiskWork(), host: {}, events })
  assert.throws(() => createAgentServer({ operations: others, events, sandboxMoves: moves }), /on other operations/)
})

test('move: one that an earlier version would have given another ASIN is refused, and says why', async t => {
  const h = await shelf(t, [ONE])
  await h.scan()
  h.sandbox.db.prepare("UPDATE item SET metadata = json_set(metadata, '$.asin', 'B000000009'), proposed_rel_path = ?").run(native('Ann Author/One [B000000009]'))
  const { items: [{ item }] } = await h.ask('find_items', { library_id: h.id })
  const { results: [result] } = await h.ask('move_items', { library_id: h.id, items: [item] })
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /another Audible ID.*re-scan before moving/)
  assert.ok(fs.existsSync(h.at(ONE)))
})
