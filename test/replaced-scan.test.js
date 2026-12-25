const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const mediaTypes = require('../src/main/media')
const { scanned, native } = require('./support/scanned')
const { until } = require('./support/door')

// A library that is scanned again while its review screen is open, which an agent can
// have done. Nothing the owner decides may be lost to it, and nothing may move that is
// not what they were looking at.

const book = (asin, title) => ({ asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus' })
const TITLES = ['One', 'Two', 'Three', 'Four']
const files = [
  ...TITLES.map((title, i) => `Books/${title} [B00000000${i}]/a.m4b`),
  'Copies/Four [B000000003]/a.m4b', 'New/Five [B000000004]/a.m4b',
]
const shelf = t => scanned(t, 'audiobooks', files, cache => {
  for (const [i, title] of [...TITLES, 'Five'].entries()) cache.setById(`B00000000${i}`, { metadata: book(`B00000000${i}`, title) })
})
const rel = title => native(`Books/${title} [B00000000${TITLES.indexOf(title)}]`)
const onDisk = root => fs.readdirSync(root, { recursive: true }).sort()
const AGAIN = /has been scanned again since this list was made/

test('replaced: a scan that is not the newest takes no decision, and says why', async t => {
  const h = await shelf(t)
  const old = h.scanId
  const { operations } = h
  operations.approveItem(old, h.at(rel('One')), true)
  const [group] = operations.getDuplicates(old)
  h.scanId = await h.scan()
  const rows = () => JSON.stringify([...h.db.prepare('SELECT * FROM item ORDER BY id').all()])
  const before = rows()
  const decisions = {
    approve: () => operations.approveItem(old, h.at(rel('Two')), true),
    unapprove: () => operations.approveItem(old, h.at(rel('One')), false),
    ...Object.fromEntries(['safe', 'fixable', 'clear'].map(mode => [mode, () => operations.approveMatching(old, { filter: 'all', mode })])),
    ignore: () => operations.ignoreItem(old, h.at(rel('Two')), true),
    keep: () => operations.keepCopy(old, group.key, group.items[1].path),
    edit: () => operations.rebuildProposal({ scanId: old, itemPath: h.at(rel('Two')), overrides: { title: 'Deux' } }),
  }
  for (const [what, decide] of Object.entries(decisions)) {
    assert.throws(decide, err => AGAIN.test(err.message) && /^Nothing was changed\. "Shelf"/.test(err.message), what)
  }
  assert.equal(rows(), before)
  assert.ok(operations.approveItem(h.scanId, h.at(rel('Two')), true), 'and the newest one does')
})

test('replaced: a move confirmed in the last scan moves nothing, though the new one would do the same', async t => {
  const h = await shelf(t)
  const old = h.scanId
  h.operations.approveItem(old, h.at(rel('One')), true)
  const confirmed = h.operations.getApproved(old)
  h.scanId = await h.scan()
  const before = onDisk(h.root)
  await assert.rejects(h.operations.executeProposals({ scanId: old, approved: confirmed }), err => AGAIN.test(err.message) && /^Nothing was moved\./.test(err.message))
  assert.deepEqual(onDisk(h.root), before, 'nor is there a moves.log')
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM move_batch').get().n, 0)
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.deepEqual(results.map(r => r.status), ['moved'])
})

// Stops a scan where it has walked and is still classifying, which for music takes
// minutes, and lets it go on.
function held(t) {
  const type = mediaTypes.get('audiobooks')
  const { classifyAll } = type
  let go
  const gate = new Promise(resolve => { go = resolve })
  let there
  const reached = new Promise(resolve => { there = resolve })
  t.mock.method(type, 'classifyAll', async (...args) => { there(); await gate; return classifyAll(...args) })
  return { reached, go }
}

for (const [what, folder] of [['the library', null], ['one folder', 'New']]) {
  test(`replaced: what is decided while ${what} is being scanned is in the new scan`, async t => {
    const h = await shelf(t)
    const { operations, library } = h
    const old = h.scanId
    operations.approveItem(old, h.at(rel('One')), true)
    operations.approveItem(old, h.at(rel('Two')), true)
    operations.ignoreItem(old, h.at(rel('Three')), true)
    const confirmed = operations.getApproved(old)

    const { reached, go } = held(t)
    const done = new Promise(resolve => h.events.on((channel, data) => { if (channel === 'metadata:done') resolve(data.scanId) }))
    const scan = folder ? operations.scanFolder(library.id, h.at(folder)) : operations.scanLibrary(library.id)
    await reached
    operations.approveItem(old, h.at(rel('One')), false)
    assert.ok(operations.rebuildProposal({ scanId: old, itemPath: h.at(rel('Two')), overrides: { title: 'Deux' } }))
    operations.approveItem(old, h.at(rel('Two')), true)
    operations.ignoreItem(old, h.at(rel('Three')), false)
    const [group] = operations.getDuplicates(old)
    const spare = group.items.find(copy => copy.path !== group.suggested)
    assert.ok(operations.keepCopy(old, group.key, spare.path))
    const before = onDisk(h.root)
    await assert.rejects(operations.executeProposals({ scanId: old, approved: confirmed }), /is being scanned/)
    assert.deepEqual(onDisk(h.root), before)
    go()
    await scan
    h.scanId = await done

    assert.notEqual(h.scanId, old)
    const [one, two, three] = ['One', 'Two', 'Three'].map(title => h.item(rel(title)))
    assert.equal(one.approved, false, 'an approval that was taken back stays so')
    assert.deepEqual([two.edited, two.metadata.title, two.approved], [true, 'Deux', true])
    assert.equal(three.ignored, false)
    assert.equal(operations.getDuplicates(h.scanId)[0].chosen, spare.path)
  })
}

test('replaced: one that is stopped or fails leaves the scan there was, and a move from it goes ahead', async t => {
  const h = await shelf(t)
  const { operations, library, scanId } = h
  operations.approveItem(scanId, h.at(rel('One')), true)
  const confirmed = operations.getApproved(scanId)
  const settled = []
  h.events.on((channel, data) => { if (channel === 'scan:settled') settled.push(data.error) })

  const { reached, go } = held(t)
  const stopped = operations.scanLibrary(library.id)
  await reached
  operations.cancelScan(library.id)
  go()
  await stopped
  t.mock.restoreAll()
  t.mock.method(mediaTypes.get('audiobooks'), 'classifyAll', async () => { throw new Error('no luck') })
  await assert.rejects(operations.scanLibrary(library.id), /no luck/)
  assert.deepEqual(settled, [null, 'no luck'])

  assert.equal(operations.getScan(library.id).scanId, scanId)
  const { results } = await operations.executeProposals({ scanId, approved: confirmed })
  assert.deepEqual(results.map(r => r.status), ['moved'])
})

test('replaced: no scan begins while files are being moved', async t => {
  const h = await shelf(t)
  const { operations, library, scanId } = h
  operations.approveMatching(scanId, { filter: 'all', mode: 'fixable' })
  const moving = operations.executeProposals({ scanId, approved: operations.getApproved(scanId) })
  await assert.rejects(operations.scanLibrary(library.id), /still being changed by a move/)
  await assert.rejects(operations.scanFolder(library.id, h.at('Books')), /still being changed by a move/)
  await moving
  assert.equal(operations.getScan(library.id).scanId, scanId)
  assert.ok(fs.existsSync(path.join(h.root, 'moves.log')))
})

// --- while the lookups are still running -------------------------------------------

// Rescans, and does something about an item in the moment its card is shown, when what
// was found is not written yet.
async function rescanDoing(h, does) {
  const stop = h.events.on((channel, data) => { if (channel === 'metadata:item') does[data.item.folderName]?.(data) })
  h.scanId = await h.scan()
  stop()
}
const named = title => path.basename(rel(title))
const SHORT = '{author}/{title}'

test('lookups: what is decided about an item just shown is not undone when it is written', async t => {
  const h = await shelf(t)
  const { operations, library } = h
  for (const title of ['One', 'Two']) operations.approveItem(h.scanId, h.at(rel(title)), true)
  // Each of these now goes somewhere it was not approved for.
  operations.updateLibrary(library.id, { layout: SHORT })
  let previewed
  await rescanDoing(h, {
    [named('One')]: ({ scanId, item }) => operations.approveItem(scanId, item.path, true),
    [named('Two')]: ({ scanId, item }) => { previewed = operations.previewProposal({ scanId, itemPath: item.path, overrides: { title: 'Deux' } }) },
    [named('Three')]: ({ scanId, item }) => {
      assert.ok(operations.rebuildProposal({ scanId, itemPath: item.path, overrides: { title: 'Trois' } }))
      operations.approveItem(scanId, item.path, true)
    },
  })
  assert.equal(h.item(rel('One')).approved, true, 'seen, and approved again')
  assert.equal(h.item(rel('Two')).approved, false, 'not seen, so no longer approved')
  assert.equal(previewed.proposedRelativePath, native('Ann Author/Deux'))
  const three = h.item(rel('Three'))
  assert.deepEqual([three.edited, three.metadata.title, three.proposedRelativePath, three.approved], [true, 'Trois', native('Ann Author/Trois'), true])
})

test('lookups: an edit of an item that is just being looked up stands, and is what is shown', async t => {
  const h = await shelf(t)
  const { operations } = h
  const shown = []
  const stop = h.events.on((channel, data) => {
    if (channel === 'scan:settled') assert.ok(operations.rebuildProposal({ scanId: operations.getScan(data.libraryId).scanId, itemPath: h.at(rel('Two')), overrides: { title: 'Deux' } }))
    if (channel === 'metadata:item' && data.item.folderName === named('Two')) shown.push(data.item.metadata.title)
  })
  h.scanId = await h.scan()
  stop()
  assert.deepEqual([h.item(rel('Two')).metadata.title, shown], ['Deux', ['Deux']])
})

test('lookups: the last item of a run that a new scan has stopped is decided about like any other', async t => {
  const h = await shelf(t)
  const { operations, library } = h
  for (const { path: at } of h.items()) operations.approveItem(h.scanId, at, true)
  operations.updateLibrary(library.id, { layout: SHORT })
  let [second, seen] = [null, null]
  const stop = h.events.on((channel, data) => {
    if (channel === 'scan:settled' && !second) queueMicrotask(() => { second ??= operations.scanLibrary(library.id) })
    if (channel === 'metadata:item' && second && !seen) {
      seen = data.item
      operations.approveItem(data.scanId, seen.path, true)
    }
  })
  await operations.scanLibrary(library.id)
  await new Promise(resolve => setImmediate(resolve))
  await second
  await until(() => !operations.scanState(library.id).lookingUp, 'the end of the second')
  stop()
  h.scanId = operations.getScan(library.id).scanId
  assert.deepEqual(operations.getApproved(h.scanId).map(item => item.path), [seen.path], 'the one that was shown, and approved again')
})

// Scans, and stops the lookups as soon as the walk is stored.
async function stoppedScan(h) {
  const stop = h.events.on((channel, data) => { if (channel === 'scan:settled') h.operations.cancelScan(data.libraryId) })
  h.scanId = await h.scan()
  stop()
}
const pending = h => h.items().filter(item => item.pending).length

test('approvals: they outlast scans that are replaced before they have looked everything up', async t => {
  const h = await shelf(t)
  const { operations } = h
  for (const title of ['Two', 'Three', 'One']) operations.approveItem(h.scanId, h.at(rel(title)), true)
  await stoppedScan(h)
  assert.ok(pending(h) >= 4)
  operations.approveItem(h.scanId, h.at(rel('Three')), false)
  await stoppedScan(h)
  h.scanId = await h.scan()
  assert.deepEqual(['One', 'Two', 'Three'].map(title => h.item(rel(title)).approved), [true, true, false])
})

test('approvals: none is carried to another proposal, however many scans it takes to know', async t => {
  const h = await shelf(t)
  const { operations, library } = h
  const was = h.item(rel('Two')).proposedRelativePath
  operations.approveItem(h.scanId, h.at(rel('Two')), true)
  operations.approveItem(h.scanId, h.at(rel('Three')), true)
  await stoppedScan(h)
  // Approved while there is nothing to see of it is approved for nothing.
  operations.approveItem(h.scanId, h.at(rel('Four')), true)
  // And an edit is one more way to another proposal.
  assert.ok(operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel('Three')), overrides: { title: 'Trois' } }))
  assert.equal(h.item(rel('Three')).approved, false)
  operations.updateLibrary(library.id, { layout: SHORT })
  await stoppedScan(h)
  h.scanId = await h.scan()
  assert.notEqual(h.item(rel('Two')).proposedRelativePath, was)
  assert.deepEqual(operations.getApproved(h.scanId), [])
})

test('approvals: what is still to be looked up is no part of a move, and stays approved', async t => {
  const h = await shelf(t)
  const { operations } = h
  for (const title of ['One', 'Two', 'Three']) operations.approveItem(h.scanId, h.at(rel(title)), true)
  await stoppedScan(h)
  // The one that was on its way when it was stopped.
  assert.ok(operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel('One')), overrides: { title: 'Eins' } }))
  operations.approveItem(h.scanId, h.at(rel('One')), true)
  const approved = operations.getApproved(h.scanId)
  const { approved: all, waiting } = operations.getActionCounts(h.scanId, { filter: 'all' })
  assert.ok(approved.length > 0 && approved.every(item => item.proposedPath))
  assert.ok(waiting >= 1)
  assert.equal(approved.length + waiting, all)
  const { results } = await operations.executeProposals({ scanId: h.scanId, approved })
  assert.ok(results.every(r => r.status === 'moved'))
  assert.equal(operations.getActionCounts(h.scanId, { filter: 'all' }).approved, waiting)
  h.scanId = await h.scan()
  assert.equal(operations.getApproved(h.scanId).length, waiting)
})

// --- one folder ----------------------------------------------------------------------

test('one folder: a link is not followed, and a library that is reached by one works', async t => {
  const h = await shelf(t)
  const outside = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sw-outside-'))
  fs.mkdirSync(path.join(outside, 'Private [B000000001]'))
  fs.writeFileSync(path.join(outside, 'Private [B000000001]', 'a.m4b'), 'x')
  // What Windows lets anybody make, and an ordinary link elsewhere.
  const link = (to, at) => fs.symlinkSync(to, at, 'junction')
  link(outside, path.join(h.root, 'Linked'))
  link(outside, path.join(h.root, 'Books', 'Deeper'))
  const before = h.operations.getScan(h.library.id).scanId
  for (const folder of ['Linked', native('Linked/Private [B000000001]')]) {
    await assert.rejects(h.operations.scanFolder(h.library.id, path.join(h.root, folder)), /^Error: Linked is a link to somewhere else, and a scan never follows links\.$/)
  }
  assert.equal(h.operations.getScan(h.library.id).scanId, before)

  const found = async () => {
    const done = new Promise(resolve => h.events.on((channel, data) => { if (channel === 'metadata:done') resolve(data.scanId) }))
    return done
  }
  let over = found()
  await h.operations.scanFolder(h.library.id, h.at('Books/Deeper'))
  h.scanId = await over
  assert.equal(h.items().length, 6)
  assert.doesNotMatch(JSON.stringify([h.items(), h.operations.getScan(h.library.id)]), /Private/)

  const alias = path.join(outside, 'alias')
  link(h.root, alias)
  const { library } = h.operations.addLibrary({ mediaType: 'audiobooks', rootPath: alias, name: 'Alias' })
  over = found()
  await h.operations.scanLibrary(library.id)
  await over
  for (const folder of [path.join(alias, 'Books'), h.at('Books')]) {
    over = found()
    assert.equal((await h.operations.scanFolder(library.id, folder)).partial.found, 4)
    await over
  }
})

test('undone: a move put back while lookups run is not lost to what they write', async t => {
  const h = await shelf(t)
  const { operations, library } = h
  operations.approveItem(h.scanId, h.at(rel('One')), true)
  const { batchId, results: [{ to }] } = await operations.executeProposals({ scanId: h.scanId, approved: operations.getApproved(h.scanId) })
  // The last book is one that takes the provider its time.
  fs.mkdirSync(h.at('Zoo/Zed'), { recursive: true })
  fs.writeFileSync(h.at('Zoo/Zed/a.m4b'), 'zed')
  let answer
  const gate = new Promise(resolve => { answer = resolve })
  let asked
  const waiting = new Promise(resolve => { asked = resolve })
  t.mock.method(mediaTypes.get('audiobooks'), 'identify', async () => { asked(); await gate; return { metadata: null } })
  const scan = h.scan()
  await waiting
  assert.ok(fs.existsSync(to))
  assert.deepEqual((await operations.undoBatch(library.id, batchId)).map(r => r.status), ['undone'])
  answer()
  h.scanId = await scan
  assert.deepEqual([h.item(rel('One')).pending, h.item(rel('One')).metadata?.title], [false, 'One'])
})
