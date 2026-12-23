const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { shelf, at, temp, save } = require('./support/shelf')

const ignoredIn = async (h, id) => (await h.items(id, 'ignored')).map(i => i.folderName)
const ignore = async (h, id, name, on = true) =>
  h.invoke('items:ignore', id, at(await h.items(id), name).path, on)
const ONE = ['One [B000000001]']

test('ignore: an ignored item is left out of the work, the bulk actions, the card and the export', async () => {
  const h = await shelf()
  const { invoke, scanId } = h
  const one = at(await h.items(scanId), 'One')
  await h.approveAll(scanId)
  assert.equal(await invoke('items:ignore', scanId, one.path, true), true)
  assert.deepEqual((await invoke('items:approved', scanId)).map(i => i.folderName[0]), ['T', 'T'])
  await invoke('items:approve', scanId, one.path, true)
  assert.equal((await h.approveAll(scanId)).length, 2)
  const counts = await invoke('items:counts', scanId)
  assert.deepEqual([counts.all, counts.issues, counts.ignored], [3, 2, 1])
  for (const f of await invoke('items:filters', h.library.id)) {
    assert.equal((await h.items(scanId, f.id)).some(i => i.path === one.path), ['all', 'ignored'].includes(f.id), f.id)
  }
  const acts = await invoke('items:action-counts', scanId, { filter: 'all' })
  assert.deepEqual([acts.fixable, acts.selected], [2, 2])
  const [card] = await invoke('libraries:cards')
  assert.deepEqual([card.metrics.items, card.metrics.issues], [3, 2])
  await invoke('items:approve-matching', scanId, { filter: 'all', mode: 'clear' })
  save.to = path.join(temp('csv'), 'p.csv')
  assert.equal((await invoke('plan:export', { scanId, filter: 'all' })).count, 2)
  assert.equal(await invoke('items:ignore', scanId, one.path, false), true)
  assert.equal((await invoke('items:counts', scanId)).issues, 3)
  assert.equal(at(await h.items(scanId), 'One').approved, false, 'taking it back approves nothing')
})

test('ignore: what was confirmed before is not moved after', async () => {
  const h = await shelf()
  const approved = await h.approveAll(h.scanId)
  await h.invoke('items:ignore', h.scanId, approved[0].path, true)
  const running = h.invoke('proposals:execute', { scanId: h.scanId, approved })
  await assert.rejects(h.invoke('items:ignore', h.scanId, approved[1].path, true), /still being changed/)
  assert.deepEqual((await running).results.map(r => r.status), ['error', 'moved', 'moved'])
  assert.ok(fs.existsSync(approved[0].path))
})

test('ignore: remembered across a rescan, a folder scan and a discarded scan', async () => {
  const h = await shelf()
  await ignore(h, h.scanId, 'One')
  assert.deepEqual(await ignoredIn(h, await h.scan()), ONE)
  const { scanId } = await h.invoke('library:scan-folder', h.library.id, path.join(h.root, 'Books'))
  assert.deepEqual(await ignoredIn(h, scanId), ONE)
  await h.invoke('scan:clear', h.library.id)
  await h.invoke('scan:clear', h.library.id)
  const again = await h.scan()
  assert.deepEqual(await ignoredIn(h, again), ONE)
  await ignore(h, again, 'One', false)
  assert.deepEqual(await ignoredIn(h, await h.scan()), [])
  await h.invoke('scan:clear', h.library.id)
  assert.deepEqual(await ignoredIn(h, await h.scan()), [])
})

test('ignore: still remembered when the scan after a discard is cancelled before it stores', async () => {
  const h = await shelf()
  await ignore(h, h.scanId, 'One')
  await h.invoke('scan:clear', h.library.id)
  h.win.on = channel => {
    if (channel !== 'scan:progress') return
    h.win.on = null
    h.invoke('library:cancel', h.library.id)
  }
  await h.invoke('library:scan', h.library.id)
  assert.equal(await h.invoke('scan:current', h.library.id), null, 'nothing was stored')
  assert.deepEqual(await ignoredIn(h, await h.scan()), ONE)
})

test('ignore: still remembered when the scan after a discard finds nothing', async () => {
  const h = await shelf(ONE)
  await ignore(h, h.scanId, 'One')
  const books = path.join(h.root, 'Books')
  const away = path.join(temp('away'), 'Books')
  fs.renameSync(books, away)
  await h.invoke('scan:clear', h.library.id)
  await h.scan()
  await h.invoke('scan:clear', h.library.id)
  fs.renameSync(away, books)
  assert.deepEqual(await ignoredIn(h, await h.scan()), ONE)
})

test('ignore: a library removed after its scan was discarded leaves nothing for the next', async () => {
  const h = await shelf()
  await ignore(h, h.scanId, 'One')
  await h.invoke('scan:clear', h.library.id)
  await h.invoke('libraries:remove', h.library.id)
  const { library } = await h.invoke('libraries:add', { mediaType: 'audiobooks', rootPath: h.root, name: 'Again' })
  assert.equal(library.id, h.library.id)
  assert.deepEqual(await ignoredIn(h, await h.scan()), [])
})

async function movedThenIgnored() {
  const h = await shelf(ONE)
  const approved = await h.approveAll(h.scanId)
  const { batchId, results } = await h.invoke('proposals:execute', { scanId: h.scanId, approved })
  await h.invoke('items:ignore', h.scanId, results[0].to, true)
  return { ...h, batchId, results }
}

test('ignore: the mark goes back with an undone move', async () => {
  const h = await movedThenIgnored()
  await h.invoke('history:undo', h.library.id, h.batchId)
  assert.deepEqual((await h.items(h.scanId, 'ignored')).map(i => i.path), [h.results[0].from])
})

test('ignore: the mark goes back with a move undone while the scan is discarded', async () => {
  const h = await movedThenIgnored()
  await h.invoke('scan:clear', h.library.id)
  await h.invoke('history:undo', h.library.id, h.batchId)
  assert.deepEqual(await ignoredIn(h, await h.scan()), ONE)
})

test('ignore: an ignored copy is never the one kept, and one in the way still stops the other', async () => {
  const h = await shelf(['Ann Author/One [B000000001]', 'Books/One [B000000001]'])
  const [here, other] = await h.items(h.scanId)
  await h.invoke('items:ignore', h.scanId, here.path, true)
  const [group] = await h.invoke('items:duplicates', h.scanId)
  assert.deepEqual([group.suggested, group.occupied], [other.path, true])
  assert.equal(await h.invoke('items:keep-copy', h.scanId, group.key, here.path), false)
  await h.invoke('items:ignore', h.scanId, other.path, true)
  assert.deepEqual(await h.invoke('items:duplicates', h.scanId), [])
})

test('ignore: a lookup arriving late says nothing about approval or being ignored', async () => {
  const h = await shelf(['Shelf/One [B000000001]'])
  await h.approveAll(h.scanId)
  // A second copy elsewhere changes the verdict on the first, which is outside
  // the folder scanned and so is looked up again from its stored row.
  const copy = path.join(h.root, 'Books', 'One [B000000001]')
  fs.mkdirSync(copy, { recursive: true })
  fs.writeFileSync(path.join(copy, 'a.m4b'), 'x')
  h.sent.length = 0
  await h.invoke('library:scan-folder', h.library.id, path.join(h.root, 'Books'))
  const giveUp = Date.now() + 10000
  while ((await h.invoke('scan:current', h.library.id)).scan.enriching) {
    assert.ok(Date.now() < giveUp, 'the lookups never finished')
    await new Promise(r => setTimeout(r, 5))
  }
  const items = h.sent.filter(([c]) => c === 'metadata:item').map(([, d]) => d.item)
  assert.equal(items.length, 2)
  for (const item of items) assert.ok(!('approved' in item) && !('ignored' in item))
})
