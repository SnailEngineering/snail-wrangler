const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PassThrough } = require('node:stream')
const { scanned } = require('./support/scanned')
const { openDrawer, rescanned, native } = require('./support/drawer')
const { withProvider } = require('./support/providers')
const { connect } = require('./support/mcp')
const http = require('../src/main/http')
const audnexus = require('../src/main/media/audiobooks/audnexus')
const { createAgentServer } = require('../src/agent/server')
const { NONE } = require('../src/agent/limits')
const { createOperations, createEvents } = require('../src/main/operations')
const { createDiskWork } = require('../src/main/disk-work')
const mediaTypes = require('../src/main/media')
const { startOf, recordNote } = require('../src/shared/fields.mjs')
const { duplicateInfoFor, stoodDown } = require('../src/shared/duplicates.mjs')

// A folder with an ASIN that was not found, whose title led to a record with another.
// The records are made up, and what a store would say is in the cache or said by a
// server of our own.

const [OWN, OTHER, THIRD] = ['B000000001', 'B000000002', 'B000000003']
const NAME = `Books/Hollow Crown [${OWN}]`
const FILED = `Ann Author/Thrones/02 - Hollow Crown [${OWN}]`
const record = (asin, more = {}) => ({ asin, title: 'Hollow Crown', subtitle: null, authors: ['Ann Author'], narrators: ['Ned Reader'], seriesName: 'Thrones', seriesPosition: '2', coverUrl: 'https://covers.invalid/1.jpg', source: 'audible', ...more })
const ALONE = { seriesName: null, seriesPosition: null }
const missing = (cache, asin, region = null) => cache.setById(asin, { metadata: null, notFound: true, reason: 'not_found' }, region)
const leadsTo = (cache, metadata, { author = 'books', title = 'hollow crown', region = null } = {}) =>
  cache.setBySearch(title, author, { metadata, matchScore: 0.95 }, region)

const seed = metadata => cache => {
  missing(cache, OWN)
  for (const author of ['books', 'ann author', 'shelf']) leadsTo(cache, metadata, { author })
}
const shelf = (t, { files = [NAME], seeded = seed(record(OTHER)) } = {}) => scanned(t, 'audiobooks', files.map(f => `${f}/a.m4b`), seeded)

const codes = item => item.issues.map(issue => issue.code)
const flagged = item => codes(item).includes('different_edition')
// What each bulk action takes, having held the counts on the buttons to it.
const bulk = h => {
  const counts = h.operations.getActionCounts(h.scanId, { filter: 'all' })
  for (const [mode, count] of [['safe', counts.unselectedSafe], ['fixable', counts.unselected]]) {
    h.operations.approveMatching(h.scanId, { filter: 'all', mode })
    assert.equal(h.items().filter(item => item.approved).length, count, mode)
    h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear' })
  }
  return [counts.safe, counts.fixable]
}
// As an earlier version left it: the record as it came, its ASIN in the proposal, and
// nothing said.
function asBefore(h, rel, { metadata = record(OTHER), to = FILED.replace(OWN, OTHER), edited = false, diff = { author: true, asin: true, changed: true } } = {}) {
  const { id } = h.item(rel)
  h.db.prepare('UPDATE item SET metadata = ?, external_id = ?, proposed_rel_path = ?, diff = ?, structural = 1, cosmetic = 0, confidence = 0.95, edited = ?, pending = 0 WHERE id = ?')
    .run(JSON.stringify(metadata), metadata.asin, native(to), JSON.stringify(diff), edited ? 1 : 0, id)
  h.db.prepare("DELETE FROM issue WHERE item_id = ? AND code = 'different_edition'").run(id)
}
const move = async (h, item) => {
  h.operations.approveItem(h.scanId, item.path, true)
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved: [item] })
  assert.deepEqual(results.map(r => r.status), ['moved'], JSON.stringify(results))
}

// --- what is proposed, and what is said ------------------------------------------

test('edition: the folder keeps its ASIN, the rest is fixed, and no bulk action takes it', async t => {
  const h = await shelf(t)
  const [item] = h.items()
  assert.equal(item.proposedRelativePath, native(FILED))
  assert.equal(item.confidence, 0.95)
  assert.equal(item.diff.asin, false)
  assert.deepEqual(item.issues.filter(i => i.code === 'different_edition'), [{ code: 'different_edition', label: `Matched to a different edition (${OTHER})`, severity: 'warning' }])
  assert.deepEqual(bulk(h), [0, 0])
  assert.equal(h.operations.getCounts(h.scanId).different_edition, 1)
  // Alone it can be, and the choice outlives a rescan.
  assert.equal(h.operations.approveItem(h.scanId, item.path, true), true)
  h.scanId = await h.scan()
  assert.equal(h.items()[0].approved, true)

  await move(h, h.items()[0])
  h.scanId = await h.scan()
  const [filed] = h.items()
  assert.deepEqual([filed.relativePath, filed.changed, codes(filed)], [native(FILED), false, []])
})

test('edition: with nobody to ask, the match stays as it was, and is still said to be another', async t => {
  const h = await shelf(t)
  const said = () => h.items().map(item => [item.metadata, item.proposedRelativePath, item.confidence, codes(item), item.lookupError])
  const was = said()
  h.db.prepare('DELETE FROM metadata_cache').run()
  for (let i = 0; i < 2; i++) {
    h.scanId = await h.scan()
    assert.deepEqual(said(), was)
    assert.deepEqual(bulk(h), [0, 0])
  }
  assert.equal(h.db.prepare('SELECT api_errors AS n FROM scan WHERE id = ?').get(h.scanId).n, 1, 'and the scan says it was not answered')
  assert.equal(h.operations.getScan(h.library.id).scan.kept, 1)
})

test('edition: only another ASIN is one', async t => {
  const found = metadata => cache => cache.setById(OWN, { metadata })
  for (const [name, options] of [
    ['its own', { seeded: found(record(OWN)) }],
    ['its own, in the other case', { seeded: found(record(OWN.toLowerCase())) }],
    ['in the other case in the folder', { files: [NAME.replace(OWN, OWN.toLowerCase())], seeded: found(record(OWN)) }],
    ['the search has the very same', { seeded: seed(record(OWN)) }],
    ['none in the folder', { files: ['Books/Hollow Crown'], seeded: seed(record(OTHER)) }],
  ]) {
    const h = await shelf(t, options)
    assert.equal(flagged(h.items()[0]), false, name)
    assert.deepEqual(bulk(h), [1, 1], name)
    if (name !== 'none in the folder') assert.equal(h.items()[0].confidence, 1, name)
  }
})

test('edition: an ISBN is an ASIN like any other, and so is one a record of another was given for', async t => {
  const isbn = '147894800X'
  const h = await shelf(t, { files: [NAME.replace(OWN, isbn)], seeded: cache => { missing(cache, isbn); leadsTo(cache, record(OTHER)) } })
  assert.equal(h.items()[0].proposedRelativePath, native(FILED.replace(OWN, isbn)))
  assert.equal(flagged(h.items()[0]), true)
  assert.deepEqual(bulk(h), [0, 0])

  // Audnexus was asked for one, and answered with another.
  const answered = await shelf(t, { seeded: cache => cache.setById(OWN, { metadata: record(OTHER) }) })
  assert.equal(answered.items()[0].proposedRelativePath, native(FILED))
  assert.equal(flagged(answered.items()[0]), true)
  assert.deepEqual(bulk(answered), [0, 0])
})

test('edition: a folder that is right already has nothing to look at', async t => {
  const h = await shelf(t, { files: [FILED] })
  assert.deepEqual([h.items()[0].changed, codes(h.items()[0])], [false, []])
  assert.equal(h.operations.getCounts(h.scanId).issues, 0)
})

test('edition: a folder with the ASIN of another book keeps it, and shows that the title is not the same', async t => {
  const h = await shelf(t, { seeded: seed(record(OTHER, { title: 'Hollow Crowns of Ash', ...ALONE })) })
  const [item] = h.items()
  assert.equal(item.proposedRelativePath, native(`Ann Author/Hollow Crowns of Ash [${OWN}]`))
  assert.deepEqual([item.diff.title, flagged(item)], [true, true])
  assert.deepEqual(bulk(h), [0, 0])
})

test('edition: a layout with no ASIN in it is held back all the same', async t => {
  const h = await shelf(t)
  h.operations.updateLibrary(h.library.id, { layout: 'no-id' })
  h.scanId = await h.scan()
  assert.equal(h.items()[0].proposedRelativePath, native('Ann Author/Thrones/02 - Hollow Crown'))
  assert.equal(flagged(h.items()[0]), true)
  assert.deepEqual(bulk(h), [0, 0])
})

// --- what the provider answers ------------------------------------------------------

async function online(handler, fn) {
  http.setOffline(false)
  try { return await withProvider(handler, fn) } finally { http.setOffline(true) }
}
const say = (res, status, body) => { res.writeHead(status); res.end(typeof body === 'string' ? body : JSON.stringify(body)) }
const product = (asin, title = 'Hollow Crown') => ({ asin, title, authors: [{ name: 'Ann Author' }] })
const folder = { folderName: `Hollow Crown [${OWN}]`, asin: OWN, relativePath: NAME, segments: NAME.split('/') }

test('edition: a request that failed is not an ASIN that was not found', async () => {
  for (const [status, body] of [[500, '{}'], [404, '<html>Bad gateway</html>'], [404, ''], [200, '<html>']]) {
    const asked = []
    const found = await online((req, res) => { asked.push(req.headers['x-host']); say(res, status, body) }, () => audnexus.fetchMetadata(folder))
    assert.equal(found.metadata, null, `${status} ${body}`)
    assert.ok(found.error, `${status} ${body}`)
    assert.deepEqual([...new Set(asked)], ['api.audnex.us'], 'and no title was searched for')
  }
})

test('edition: a search that has the folder\'s own ASIN has the book itself', async () => {
  const answer = (req, res) => (req.headers['x-host'] === 'api.audnex.us'
    ? say(res, 404, { error: { code: 'NOT_FOUND' } })
    : say(res, 200, { products: [product(OTHER), product(OWN.toLowerCase(), 'Hollow Crown (Unabridged)')] }))
  const own = await online(answer, () => audnexus.fetchMetadata(folder))
  assert.deepEqual([own.metadata.asin, own.metadata.folderAsin, own.matchScore], [OWN.toLowerCase(), undefined, 1])
  const other = await online(answer, () => audnexus.fetchMetadata({ ...folder, asin: THIRD }))
  assert.deepEqual([other.metadata.asin, other.metadata.folderAsin], [OTHER, THIRD])
})

test('edition: the book itself is remembered by its ASIN, and is one however little its title is like', async () => {
  const kept = new Map()
  const cache = { getById: id => kept.get(id) ?? { notFound: true }, setById: (id, value) => kept.set(id, value), getBySearch: () => null, setBySearch: () => {} }
  const answer = (req, res) => say(res, 200, { products: [product(OTHER, 'Zzz'), product(OWN, 'Qqqq')] })
  const own = await online(answer, () => audnexus.fetchMetadata(folder, cache))
  assert.deepEqual([own.metadata?.title, own.matchScore], ['Qqqq', 1])
  assert.equal(kept.get(OWN)?.metadata.title, 'Qqqq')
  const again = await audnexus.fetchMetadata(folder, cache)
  assert.deepEqual([again.metadata.title, again.fromCache], ['Qqqq', true])
})

test('edition: what is refreshed is the record that was found', async () => {
  const asked = []
  const cache = { getById: () => ({ notFound: true }), getBySearch: (title, author) => { asked.push({ title, author }); return { metadata: record(OTHER), matchScore: 0.9, stale: true } } }
  assert.deepEqual((await audnexus.fetchMetadata(folder, cache)).refresh, asked, 'where it was found, which is by its title')
})

// --- whose decision it is --------------------------------------------------------------

test('edition: the owner can say that it is the other one', async t => {
  for (const choose of [drawer => drawer.pick(record(OTHER)), drawer => drawer.type({ asin: OTHER })]) {
    const h = await shelf(t)
    const drawer = openDrawer(h, NAME)
    assert.equal(drawer.values.asin, OWN, 'the form has what the folder keeps')
    const chosen = choose(drawer).apply()
    assert.equal(chosen.proposedRelativePath, native(FILED.replace(OWN, OTHER)))
    assert.equal(chosen.metadata.coverUrl, record(OTHER).coverUrl)
    assert.equal(flagged(h.items()[0]), false)
    assert.equal(bulk(h)[1], 1)
    await rescanned(h)
    assert.equal(flagged(h.items()[0]), false)
    // And a later edit of something else leaves it so.
    assert.equal(openDrawer(h, NAME).type({ seriesPosition: '3' }).apply().proposedRelativePath, native(`Ann Author/Thrones/03 - Hollow Crown [${OTHER}]`))
    await move(h, h.items()[0])
    h.scanId = await h.scan()
    assert.deepEqual([h.items()[0].edited, h.items()[0].changed, flagged(h.items()[0])], [true, false, false])
  }
})

test('edition: an edit of something else does not say so', async t => {
  const h = await shelf(t)
  const edited = openDrawer(h, NAME).type({ author: 'Bea Writer' }).apply()
  assert.equal(edited.proposedRelativePath, native(`Bea Writer/Thrones/02 - Hollow Crown [${OWN}]`))
  assert.equal(flagged(h.items()[0]), true)
  assert.deepEqual(bulk(h), [0, 0])
  await rescanned(h)
  assert.equal(flagged(h.items()[0]), true)
  assert.deepEqual(bulk(h), [0, 0])

  // One that was right as it was, and is offered a move by the edit.
  const quiet = await shelf(t, { files: [FILED] })
  openDrawer(quiet, FILED).type({ author: 'Bea Writer' }).apply()
  assert.deepEqual(bulk(quiet), [0, 0])
})

test('edition: an ASIN that was cleared stays cleared', async t => {
  const h = await shelf(t)
  assert.equal(openDrawer(h, NAME).type({ asin: '' }).apply().proposedRelativePath, native('Ann Author/Thrones/02 - Hollow Crown'))
  await rescanned(h)
})

test('edition: the edit of a book that was moved by hand goes with the ASIN it has', async t => {
  const h = await shelf(t)
  openDrawer(h, NAME).type({ author: 'Bea Writer' }).apply()
  fs.mkdirSync(h.at('Elsewhere'))
  fs.renameSync(h.at(NAME), h.at(NAME.replace('Books', 'Elsewhere')))
  h.scanId = await h.scan()
  const [item] = h.items()
  assert.deepEqual([item.edited, item.proposedRelativePath], [true, native(`Bea Writer/Thrones/02 - Hollow Crown [${OWN}]`)])
})

test('edition: the form says which record was matched, where it is another', async t => {
  const h = await shelf(t)
  const { editFields } = h.operations.getMediaType(h.library.id)
  const notes = (item, values = startOf(item, editFields), picked = null) => editFields.map(field => recordNote(item, field, values[field.id], picked)).filter(Boolean)
  const [item] = h.items()
  assert.deepEqual(notes(item), [`Matched record: ${OTHER}`])
  assert.deepEqual(notes(item, { asin: OTHER.toLowerCase() }), [], 'the same by now')
  assert.deepEqual(notes(item, { asin: THIRD }, { record: record(THIRD) }), [], 'another was picked')
  openDrawer(h, NAME).pick(record(OTHER)).apply()
  assert.deepEqual(notes(h.items()[0]), [])
})

test('edition: the exported plan has the ASIN the folder keeps', async t => {
  const h = await shelf(t)
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-plan-')), 'plan.csv')
  const operations = createOperations({ db: h.db, work: createDiskWork(), host: { saveFile: async () => file }, events: createEvents() })
  await operations.exportPlan({ scanId: h.scanId, filter: 'all' })
  const [header, row] = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => line.split(',').map(cell => cell.replaceAll('"', '')))
  assert.equal(row[header.indexOf('ASIN')], OWN)
})

test('edition: a publisher in brackets is no ASIN', async t => {
  const name = 'Books/Hollow Crown [Blackstone]'
  const h = await shelf(t, { files: [name] })
  const [item] = h.items()
  assert.deepEqual([item.proposedRelativePath, flagged(item)], [native(FILED.replace(OWN, OTHER)), false])
  assert.deepEqual(bulk(h), [1, 1])
  asBefore(h, name)
  assert.deepEqual(bulk(h), [1, 1], 'nor in a scan from before')
  assert.equal(openDrawer(h, name).type({ asin: 'Blackstone' }).errors.asin, 'Looks like B003P2WO5E or 1478948000')
})

test('edition: the SQL and the code agree on what an ASIN is', async t => {
  const h = await shelf(t)
  const places = Array.from({ length: 9 }, (_, i) => `B${'x'.repeat(i)}4${'x'.repeat(8 - i)}`)
  for (const id of [...places, 'Blackstone', 'Brilliance', '123456789X', '1234567890', '12345678X0', 'B00000001', 'B0000000001', 'A000000001', '2020']) {
    const name = `Hollow Crown [${id}]`
    asBefore(h, NAME)
    h.db.prepare('UPDATE item SET name = ?').run(name)
    assert.equal(h.operations.getActionCounts(h.scanId, { filter: 'all' }).fixable === 0, !!mediaTypes.get('audiobooks').fieldsFromName(name).asin, id)
    h.db.prepare('UPDATE item SET name = ?').run(NAME.split('/')[1])
  }
})

// --- copies ------------------------------------------------------------------------------

test('edition: two folders that lead to one record are two editions', async t => {
  const files = [NAME, `Books/Hollow Crown [${THIRD}]`, `Shelf/Hollow Crown [${OTHER}]`]
  const h = await shelf(t, { files, seeded: cache => { seed(record(OTHER))(cache); missing(cache, THIRD); cache.setById(OTHER, { metadata: record(OTHER) }) } })
  assert.deepEqual(h.operations.getDuplicates(h.scanId), [])
  assert.equal(new Set(h.items().map(item => item.proposedRelativePath)).size, 3)
  assert.deepEqual(h.items().map(flagged), [true, true, false])
  assert.deepEqual(bulk(h), [1, 1])
})

test('edition: two folders with one ASIN are still copies of one book', async t => {
  const h = await shelf(t, { files: [NAME, FILED] })
  const [group] = h.operations.getDuplicates(h.scanId)
  assert.equal(group.items.length, 2)
  assert.deepEqual(grouped(h), [[NAME, FILED].sort()])
})

const PLAIN = 'Books/Hollow Crown'
const SECOND = `Books/Hollow Crown [${THIRD}]`
const copies = (t, files) => shelf(t, { files, seeded: cache => { seed(record(OTHER))(cache); missing(cache, THIRD); cache.setById(OTHER, { metadata: record(OTHER) }) } })
// The groups by their paths, each card having been asked whether it says the same.
const grouped = h => {
  const groups = h.operations.getDuplicates(h.scanId)
  const type = h.operations.getMediaType(h.library.id)
  const byKey = new Map(groups.map(group => [group.key, group]))
  const within = new Set(groups.flatMap(group => group.items.map(item => item.path)))
  for (const item of h.items()) assert.equal(!!duplicateInfoFor(item, byKey, type), within.has(item.path), item.relativePath)
  return groups.map(group => group.items.map(item => item.relativePath.split(path.sep).join('/')).sort()).sort()
}
const safe = h => {
  const exclude = [...stoodDown(h.operations.getDuplicates(h.scanId))]
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe', exclude })
  return h.operations.getApproved(h.scanId).map(item => item.relativePath.split(path.sep).join('/'))
}

test('edition: a folder with no ASIN is a copy of the one with the same record', async t => {
  const h = await copies(t, [FILED, PLAIN])
  assert.deepEqual(grouped(h), [[FILED, PLAIN].sort()])
  assert.deepEqual(safe(h), [])
  assert.equal(h.operations.getDuplicates(h.scanId)[0].suggested, h.at(FILED))
  // The one that says which it is is the one to keep, however well the other is filed.
  const filed = await copies(t, ['Ann Author/Thrones/02 - Hollow Crown', NAME])
  assert.equal(filed.operations.getDuplicates(filed.scanId)[0].suggested, filed.at(NAME))
  assert.deepEqual(safe(filed), [])
})

test('edition: one that could be a copy of either of two is never left to look like the only one', async t => {
  const h = await copies(t, [FILED, SECOND, PLAIN])
  assert.deepEqual(grouped(h), [[FILED, PLAIN].sort()])
  assert.deepEqual(safe(h), [])
  // Chosen all the same, and that is remembered.
  const [{ key }] = h.operations.getDuplicates(h.scanId)
  assert.equal(h.operations.keepCopy(h.scanId, key, h.at(PLAIN)), true)
  h.scanId = await h.scan()
  assert.equal(h.operations.getDuplicates(h.scanId)[0].chosen, h.at(PLAIN))
})

test('edition: a copy of the record itself is that one\'s, and not the swapped one\'s', async t => {
  const REAL = `Shelf/Hollow Crown [${OTHER}]`
  assert.deepEqual(grouped(await copies(t, [FILED, SECOND, REAL, PLAIN])), [[PLAIN, REAL].sort()])
  assert.deepEqual(grouped(await copies(t, [FILED, `Shelf/Hollow Crown [${OWN}]`, REAL, PLAIN])), [[PLAIN, REAL].sort(), [FILED, `Shelf/Hollow Crown [${OWN}]`].sort()].sort())
  // As the owner said it is.
  const h = await copies(t, [NAME, REAL])
  openDrawer(h, NAME).pick(record(OTHER)).apply()
  assert.deepEqual(grouped(h), [[NAME, REAL].sort()])
})

test('edition: a choice of copy holds when another joins the group', async t => {
  const h = await copies(t, [NAME, `Shelf/Hollow Crown [${OWN}]`])
  const [{ key }] = h.operations.getDuplicates(h.scanId)
  h.operations.keepCopy(h.scanId, key, h.at(`Shelf/Hollow Crown [${OWN}]`))
  fs.mkdirSync(h.at(PLAIN), { recursive: true })
  fs.writeFileSync(h.at(`${PLAIN}/a.m4b`), 'x')
  h.scanId = await h.scan()
  assert.equal(grouped(h)[0].length, 3)
  assert.equal(h.operations.getDuplicates(h.scanId)[0].chosen, h.at(`Shelf/Hollow Crown [${OWN}]`))
})

// --- other stores, and scans from before ------------------------------------------------------

test('edition: a store that sells it settles it', async t => {
  const h = await shelf(t)
  assert.equal(flagged(h.items()[0]), true)
  h.operations.updateLibrary(h.library.id, { options: { region: 'uk' } })
  assert.deepEqual(bulk(h), [0, 0], 'nothing has been asked yet')
  const asked = []
  h.scanId = await online((req, res) => { asked.push(req.url); say(res, 200, product(OWN)) }, h.scan)
  assert.deepEqual(asked, [`/books/${OWN}?region=uk`])
  assert.deepEqual([h.items()[0].metadata.asin, flagged(h.items()[0])], [OWN, false])
  assert.deepEqual(bulk(h), [1, 1])
})

test('edition: a match from an earlier scan is in no bulk action, and is asked for again', async t => {
  for (const name of [NAME, NAME.toLowerCase(), NAME.replace(OWN, '147894800X')]) {
    const h = await shelf(t, { files: [name], seeded: cache => { seed(record(OTHER))(cache); missing(cache, '147894800X') } })
    asBefore(h, name)
    assert.deepEqual(bulk(h), [0, 0], name)
  }
  const h = await shelf(t)
  asBefore(h, NAME)
  // Ticked by "Select safe fixes" while that still took it.
  h.db.prepare('UPDATE item SET approved = 1').run()
  h.scanId = await h.scan()
  const [item] = h.items()
  assert.deepEqual([item.approved, item.proposedRelativePath, flagged(item)], [false, native(FILED), true])
})

test('edition: one ticked in an earlier version is not moved until it is scanned again', async t => {
  const h = await copies(t, [NAME, 'Shelf/Hollow Crown'])
  asBefore(h, NAME)
  h.db.prepare("UPDATE item SET approved = 1 WHERE rel_path = ?").run(native(NAME))
  // Another folder is scanned again, and this one copied as it was.
  h.scanId = (await h.operations.scanFolder(h.library.id, h.at('Shelf'))).scanId
  while (h.operations.scanState(h.library.id).lookingUp) await new Promise(resolve => setTimeout(resolve, 5))
  const approved = h.operations.getApproved(h.scanId)
  assert.deepEqual(approved.map(item => item.proposedRelativePath), [native(FILED.replace(OWN, OTHER))])
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved })
  assert.deepEqual(results.map(result => result.status), ['error'])
  assert.match(results[0].reason, /re-scan before moving/)
  assert.ok(fs.existsSync(h.at(NAME)))
  h.scanId = await h.scan()
  await move(h, h.item(NAME))
  assert.ok(fs.existsSync(h.at(FILED)))
})

test('edition: only audiobooks have moves that are out of date', () => {
  for (const type of mediaTypes.list()) assert.equal(!!type.outdated, type.id === 'audiobooks', type.id)
})

test('edition: an edit of something else in an earlier scan gives the folder its own ASIN back', async t => {
  const h = await shelf(t)
  asBefore(h, NAME)
  assert.equal(openDrawer(h, NAME).type({ author: 'Bea Writer' }).apply().proposedRelativePath, native(`Bea Writer/Thrones/02 - Hollow Crown [${OWN}]`))
  assert.deepEqual(bulk(h), [0, 0])
})

test('edition: an edit from an earlier version has the ASIN it was given', async t => {
  const h = await shelf(t)
  asBefore(h, NAME, { edited: true })
  // Nobody can tell whether it was given on purpose, so it is for the owner to look at.
  assert.deepEqual(bulk(h), [0, 0])
  h.scanId = await h.scan()
  assert.equal(h.items()[0].proposedRelativePath, native(FILED.replace(OWN, OTHER)))
  assert.equal(flagged(h.items()[0]), true)
  assert.deepEqual(bulk(h), [0, 0])
  // Another edit of something else does not say so either, and giving the ASIN does.
  openDrawer(h, NAME).type({ seriesPosition: '3' }).apply()
  assert.deepEqual(bulk(h), [0, 0])
  openDrawer(h, NAME).pick(record(OTHER)).apply()
  assert.deepEqual([bulk(h)[1], flagged(h.items()[0])], [1, false])
  await rescanned(h)
  assert.deepEqual([bulk(h)[1], flagged(h.items()[0])], [1, false])
})

test('edition: an edit from an earlier version is moved when it is approved by itself', async t => {
  const h = await shelf(t)
  asBefore(h, NAME, { edited: true })
  await move(h, h.items()[0])
})

test('edition: one whose ASIN was cleared by an earlier version is not held back', async t => {
  const h = await shelf(t)
  asBefore(h, NAME, { edited: true, metadata: record(null), to: 'Ann Author/Thrones/02 - Hollow Crown' })
  assert.equal(bulk(h)[1], 1)
})

test('edition: a match from an earlier scan with the folder\'s ASIN, or none to compare, is as it was', async t => {
  const h = await shelf(t, { files: [NAME, 'Books/Plain'], seeded: cache => { cache.setById(OWN, { metadata: record(OWN) }); leadsTo(cache, record(OTHER, { title: 'Plain' }), { title: 'plain' }) } })
  assert.deepEqual(bulk(h), [2, 2])
})

// --- the agent --------------------------------------------------------------------------------

test('edition: an agent is told of it, and shown the same', async t => {
  const h = await shelf(t)
  const [input, output] = [new PassThrough(), new PassThrough()]
  const server = createAgentServer({ operations: h.operations, events: { on: () => () => {} }, limits: NONE })
  const handle = server.connect({ input, output })
  t.after(() => { server.close(); return handle.close() })
  const client = connect({ send: input, receive: output })
  await client.open()
  const found = await client.ask('find_items', { library_id: h.library.id, issue: 'different_edition' })
  const [{ item }] = found.items
  const told = await client.ask('explain_item', { item })
  assert.ok(told.issues.some(issue => issue.code === 'different_edition' && issue.label.includes(OTHER)))
  assert.equal(told.match.provider_id, OTHER)
  assert.equal(told.proposed_path, native(FILED))
  const preview = await client.ask('preview_correction', { item, fields: { asin: OTHER } })
  assert.deepEqual(preview.changes, [{ field: 'asin', from: OWN, to: OTHER }])
  assert.equal(preview.proposed_path, native(FILED.replace(OWN, OTHER)))
})
