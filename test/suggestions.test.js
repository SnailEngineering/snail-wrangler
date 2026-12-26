const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const itemsRepo = require('../src/main/db/repo/items')
const suggestionsRepo = require('../src/main/db/repo/suggestions')
const { operationsForAgents } = require('../src/main/operations/agent')
const mediaTypes = require('../src/main/media')
const { transaction } = require('../src/main/db')
const { scanned, native, id3 } = require('./support/scanned')

// What an agent suggests, and what becomes of it. It is the owner who decides: nothing
// here may happen because something was suggested, and what is accepted has to be what
// was on show.

const book = (asin, title) => ({ asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus' })
const TITLES = ['One', 'Two', 'Three', 'Four']
const files = [...TITLES.map((title, i) => `Books/${title} [B00000000${i}]/a.m4b`), 'Copies/Four [B000000003]/a.m4b', 'New/Five [B000000004]/a.m4b']
const rel = title => (title === 'Five' ? 'New/Five [B000000004]' : `Books/${title} [B00000000${TITLES.indexOf(title)}]`)

async function shelf(t) {
  const h = await scanned(t, 'audiobooks', files, cache => {
    for (const [i, title] of [...TITLES, 'Five'].entries()) cache.setById(`B00000000${i}`, { metadata: book(`B00000000${i}`, title) })
  })
  const { operations } = h
  h.suggest = (title, asked) => operations.suggest({ scanId: h.scanId, itemPath: h.at(rel(title)), kind: 'approve', reason: 'It fits.', agent: 'Tester', ...asked })
  h.accept = id => operations.acceptSuggestion(h.scanId, id)
  h.of = title => h.item(rel(title))?.suggestions
  h.tab = () => operations.getPage(h.scanId, { filter: 'agent' }).items.map(item => item.relativePath)
  h.actions = (filter = 'all') => operations.getActionCounts(h.scanId, { filter })
  h.group = () => operations.getDuplicates(h.scanId)[0]
  h.move = async title => {
    operations.approveItem(h.scanId, h.at(rel(title)), true)
    const { results, batchId } = await operations.executeProposals({ scanId: h.scanId, approved: operations.getApproved(h.scanId) })
    assert.deepEqual(results.map(r => r.status), ['moved'])
    return { batchId, to: path.relative(h.root, results[0].to) }
  }
  // Stopped before anything has been looked up.
  h.stoppedScan = async () => {
    const stop = h.events.on((channel, data) => { if (channel === 'scan:settled') operations.cancelScan(data.libraryId) })
    h.scanId = await h.scan()
    stop()
  }
  h.folderScan = async folder => {
    const done = new Promise(resolve => { const stop = h.events.on((channel, data) => { if (channel === 'metadata:done') { stop(); resolve(data.scanId) } }) })
    await operations.scanFolder(h.library.id, h.at(folder))
    h.scanId = await done
  }
  h.rows = () => ['item', 'issue', 'scan', 'app_setting', 'library'].map(table => h.db.prepare(`SELECT * FROM ${table}`).all().map(row => ({ ...row })))
  h.all = () => h.db.prepare('SELECT * FROM suggestion ORDER BY id').all().map(row => ({ ...row }))
  return h
}
const spareOf = group => group.items.find(copy => copy.path !== group.suggested)

// --- it changes nothing by itself ------------------------------------------------

test('suggest: nothing about any item is changed, and only an open rematch is left out of bulk actions', async t => {
  const h = await shelf(t)
  const { operations } = h
  operations.approveItem(h.scanId, h.at(rel('Two')), true)
  const [rows, actions, counts, approved] = [h.rows(), h.actions(), operations.getCounts(h.scanId), operations.getApproved(h.scanId)]
  h.suggest('One')
  const spare = path.relative(h.root, spareOf(h.group()).path)
  operations.suggest({ scanId: h.scanId, itemPath: path.join(h.root, spare), kind: 'keep_copy', reason: 'The better one.' })
  assert.deepEqual(h.rows(), rows)
  assert.deepEqual(h.actions(), actions, 'an approve and a keep_copy leave the buttons alone')

  // One that is approved already keeps its approval.
  h.suggest('Two', { kind: 'rematch', fields: { title: 'Deux' } })
  h.suggest('Three', { kind: 'rematch', fields: { title: 'Trois' } })
  assert.deepEqual(h.rows(), rows)
  assert.deepEqual(operations.getApproved(h.scanId).map(i => i.path), approved.map(i => i.path))
  const { agent, ...rest } = operations.getCounts(h.scanId)
  assert.deepEqual({ agent: 0, ...rest }, counts)
  assert.equal(agent, 4)
  assert.deepEqual(h.tab().length, 4)

  // What is left out is counted, and is what makes up the difference.
  const now = h.actions()
  assert.deepEqual([now.doubted, now.doubtedSafe], [1, 1])
  assert.deepEqual([now.unselected + now.doubted, now.unselectedSafe + now.doubtedSafe], [actions.unselected, actions.unselectedSafe])
  assert.equal(now.selected, 1)
  for (const [filter, mode] of [['all', 'safe'], ['agent', 'fixable'], ['all', 'fixable']]) {
    operations.approveMatching(h.scanId, { filter, mode })
    assert.equal(h.item(rel('Three')).approved, false, `${filter} ${mode}`)
  }
  assert.equal(h.item(rel('One')).approved, true)
  assert.equal(operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear' }) > 0, true)

  // And back in, once somebody has decided.
  assert.ok(operations.dismissSuggestion(h.scanId, h.of('Three')[0].id))
  operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe' })
  assert.equal(h.item(rel('Three')).approved, true)
  assert.equal(h.actions().doubted, 1, 'Two, which was unapproved with the rest')
})

// --- accepting -------------------------------------------------------------------

test('accept: an approve is one approval, as the button on the card would give', async t => {
  const h = await shelf(t)
  const { id } = h.suggest('One')
  const item = h.accept(id)
  assert.deepEqual([item.approved, item.suggestions], [true, []])
  assert.deepEqual(h.operations.getApproved(h.scanId).map(i => i.relativePath), [native(rel('One'))])
  const accepted = h.rows()
  h.operations.approveItem(h.scanId, h.at(rel('One')), false)
  h.operations.approveItem(h.scanId, h.at(rel('One')), true)
  assert.deepEqual(h.rows(), accepted)
  assert.throws(() => h.accept(id), /not there any more/)
  assert.throws(() => h.suggest('One'), /approved already/)
})

test('accept: a rematch puts the item where it was said to go, as an edit, and approves nothing', async t => {
  const h = await shelf(t)
  h.operations.approveItem(h.scanId, h.at(rel('One')), true)
  const made = h.suggest('One', { kind: 'rematch', fields: { title: ' Eins ', author: 'Ann Author' } })
  assert.deepEqual([made.fields, made.status, made.state], [{ title: 'Eins' }, 'open', 'open'], 'only what would be different')
  assert.match(made.proposedRelativePath, /Eins/)
  const item = h.accept(made.id)
  assert.deepEqual([item.edited, item.metadata.title, item.proposedRelativePath, item.approved], [true, 'Eins', made.proposedRelativePath, false])
})

test('accept: keeping a copy stands the others down', async t => {
  const h = await shelf(t)
  const { operations } = h
  const { suggested } = h.group()
  operations.approveItem(h.scanId, suggested, true)
  const spare = spareOf(h.group()).path
  const { id } = operations.suggest({ scanId: h.scanId, itemPath: spare, kind: 'keep_copy', reason: 'Better sound.' })
  h.accept(id)
  assert.equal(h.group().chosen, spare)
  assert.deepEqual(operations.getApproved(h.scanId), [])
  assert.throws(() => operations.suggest({ scanId: h.scanId, itemPath: spare, kind: 'keep_copy', reason: 'x' }), /being kept already/)
})

test('accept: what is no longer as it was on show is refused, and nothing is changed', async t => {
  const h = await shelf(t)
  const { operations } = h
  const refused = (id, why) => {
    const before = [h.rows(), h.all()]
    assert.throws(() => h.accept(id), why)
    assert.deepEqual([h.rows(), h.all()], before)
  }
  // Going somewhere else.
  const one = h.suggest('One')
  operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel('One')), overrides: { title: 'Eins' } })
  assert.deepEqual([h.of('One')[0].state, h.tab()], ['outdated', []])
  refused(one.id, /something else was proposed/)
  // Another in its place, a moment before the click.
  const [first, second] = ['Zwei', 'Deux'].map(title => h.suggest('Two', { kind: 'rematch', fields: { title } }))
  assert.notEqual(first.id, second.id)
  refused(first.id, /not there any more/)
  operations.withdraw({ scanId: h.scanId, itemPath: h.at(rel('Two')), kind: 'rematch' })
  assert.ok(h.suggest('Two', { kind: 'rematch', fields: { title: 'Dos' } }).id > second.id, 'no id is given out twice')
  refused(second.id, /not there any more/)
  // Matched to something else, and going to the same place.
  const five = h.suggest('Five')
  h.db.prepare("UPDATE item SET external_id = 'B000000099' WHERE rel_path = ?").run(native(rel('Five')))
  refused(five.id, /something else was proposed/)
  // Set aside.
  const three = h.suggest('Three', { kind: 'rematch', fields: { title: 'Trois' } })
  operations.ignoreItem(h.scanId, h.at(rel('Three')), true)
  assert.equal(h.tab().includes(native(rel('Three'))), false)
  refused(three.id, /is ignored/)
  operations.ignoreItem(h.scanId, h.at(rel('Three')), false)
  // A layout changed since would put the match somewhere else.
  operations.updateLibrary(h.library.id, { layout: '{author}/{title}' })
  refused(three.id, /no longer put the item where the suggestion says/)
  for (const id of [0, -1, 1.5, null, undefined, '1', {}, 999]) refused(id, /not there any more/)
})

test('accept: a copy that is stood down or alone since is not acted on', async t => {
  const h = await shelf(t)
  const { operations } = h
  const { suggested } = h.group()
  const spare = spareOf(h.group()).path
  const approve = operations.suggest({ scanId: h.scanId, itemPath: suggested, kind: 'approve', reason: 'x' })
  assert.throws(() => operations.suggest({ scanId: h.scanId, itemPath: spare, kind: 'approve', reason: 'x' }), /another copy/)
  const keep = operations.suggest({ scanId: h.scanId, itemPath: spare, kind: 'keep_copy', reason: 'x' })
  assert.equal(operations.getCounts(h.scanId).agent, 2)
  operations.keepCopy(h.scanId, h.group().key, spare)
  assert.equal(operations.getCounts(h.scanId).agent, 0, 'one is stood down, and the other is done')
  assert.throws(() => h.accept(approve.id), /other copies/)
  operations.keepCopy(h.scanId, h.group().key, suggested)
  assert.equal(operations.getCounts(h.scanId).agent, 2)
  // The other copy turns out to be another book.
  operations.rebuildProposal({ scanId: h.scanId, itemPath: suggested, overrides: { asin: 'B000000077' } })
  assert.equal(operations.getCounts(h.scanId).agent, 0)
  assert.throws(() => h.accept(keep.id), /other copies/)
})

test('accept: not while files are being moved, nor in a scan that was replaced', async t => {
  const h = await shelf(t)
  const { operations } = h
  const [one, two] = [h.suggest('One'), h.suggest('Two')]
  operations.approveItem(h.scanId, h.at(rel('One')), true)
  const moving = operations.executeProposals({ scanId: h.scanId, approved: operations.getApproved(h.scanId) })
  assert.throws(() => h.accept(two.id), /still being changed/)
  await moving
  const old = h.scanId
  h.scanId = await h.scan()
  const AGAIN = /has been scanned again since this list was made/
  const before = h.all()
  const at = { scanId: old, itemPath: h.at(rel('Two')) }
  assert.throws(() => operations.suggest({ ...at, kind: 'approve', reason: 'x' }), err => AGAIN.test(err.message) && /^Nothing was suggested\./.test(err.message))
  assert.throws(() => operations.withdraw({ ...at, kind: 'approve' }), AGAIN)
  for (const decide of ['acceptSuggestion', 'dismissSuggestion']) assert.throws(() => operations[decide](old, two.id), AGAIN)
  assert.deepEqual(h.all(), before)
  assert.throws(() => h.accept(one.id), /not there any more/, 'nor by the id it had there')
  assert.throws(() => h.accept(two.id), /not there any more/)
  assert.equal(h.accept(h.of('Two')[0].id).approved, true)
})

// --- following the item ----------------------------------------------------------

test('follow: each is on its item after full, partial and stopped scans, and waits for the lookups', async t => {
  const h = await shelf(t)
  h.suggest('One')
  h.suggest('Five', { kind: 'rematch', fields: { title: 'Cinq' } })
  const said = title => h.of(title).map(({ id, ...rest }) => rest)
  const [one, five] = [said('One'), said('Five')]
  const same = what => assert.deepEqual([said('One'), said('Five'), h.of('Two')], [one, five, []], what)
  h.scanId = await h.scan(); same('a full scan')
  await h.folderScan('New'); same('its folder')
  await h.folderScan('Books'); same('another folder')

  await h.stoppedScan()
  const waiting = h.items().filter(item => item.pending && item.suggestions.length > 0)
  assert.ok(waiting.length > 0)
  for (const { suggestions: [{ id, state }], path: itemPath } of waiting) {
    assert.equal(state, 'waiting')
    assert.throws(() => h.accept(id), /still being looked up/)
    assert.throws(() => h.operations.suggest({ scanId: h.scanId, itemPath, kind: 'approve', reason: 'x' }), /still being looked up/)
  }
  assert.equal(h.operations.getCounts(h.scanId).agent, 2 - waiting.length)
  await h.stoppedScan()
  h.scanId = await h.scan(); same('two that were stopped')
  // Out of date while something else is proposed, and good again when it is not.
  h.operations.updateLibrary(h.library.id, { layout: '{author}/{title}' })
  h.scanId = await h.scan()
  assert.deepEqual([h.of('One')[0].state, h.tab(), h.actions().doubted], ['outdated', [], 0])
})

test('follow: what is suggested and dismissed while a scan runs is in the new one', async t => {
  const h = await shelf(t)
  const { id } = h.suggest('One')
  const scan = h.scan()
  h.operations.dismissSuggestion(h.scanId, id)
  h.suggest('Two')
  h.scanId = await scan
  assert.deepEqual([h.of('One'), h.of('Two').length], [[], 1])
  assert.equal(h.suggest('One').status, 'dismissed')
})

test('follow: a move settles what was open, undo opens nothing, and a dismissal outlasts both', async t => {
  const h = await shelf(t)
  h.suggest('One')
  h.operations.dismissSuggestion(h.scanId, h.suggest('One', { kind: 'rematch', fields: { title: 'Eins' } }).id)
  h.suggest('Two')
  const { batchId, to } = await h.move('One')
  assert.deepEqual(h.item(to).suggestions, [])
  assert.deepEqual(h.all().map(s => [s.kind, s.status]), [['rematch', 'dismissed'], ['approve', 'open']])
  h.scanId = await h.scan()
  assert.deepEqual((await h.operations.undoBatch(h.library.id, batchId)).map(r => r.status), ['undone'])
  assert.deepEqual([h.of('One'), h.of('Two').length], [[], 1])
  h.scanId = await h.scan()
  assert.equal(h.suggest('One', { kind: 'rematch', fields: { title: 'Eins' } }).status, 'dismissed')
  assert.equal(h.suggest('One').status, 'open')
})

test('follow: a row takes them along wherever it goes, and one that was in its way takes its own away', async t => {
  const h = await shelf(t)
  const { db, scanId } = h
  h.suggest('One')
  h.suggest('Two')
  h.operations.dismissSuggestion(scanId, h.suggest('Three').id)
  itemsRepo.recaseFolder(db, scanId, 'Books', 'BOOKS')
  const again = title => h.item(rel(title).replace('Books', 'BOOKS'))
  assert.deepEqual(['One', 'Two', 'Three'].map(title => again(title).suggestions.map(s => s.state)), [['open'], ['open'], []])
  itemsRepo.respell(db, scanId, [[native('BOOKS/One [B000000000]'), native('BOOKS/one [B000000000]')]])
  assert.equal(h.item('BOOKS/one [B000000000]').suggestions.length, 1)
  // Two is moved to where the row of One still is.
  itemsRepo.relocate(db, scanId, native('BOOKS/Two [B000000001]'), native('BOOKS/one [B000000000]'), { name: 'one [B000000000]' })
  assert.equal(h.item('BOOKS/one [B000000000]').metadata.title, 'Two')
  assert.deepEqual(h.all().map(s => s.status), ['dismissed'])
})

test('follow: not to another thing that is at the path now, nor beyond the scans', async t => {
  const h = await shelf(t)
  const { id } = h.suggest('Five')
  h.suggest('One')
  // The folder is another book's from now on, by what it is matched to.
  h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel('Five')), overrides: { asin: 'B000000055' } })
  assert.throws(() => h.accept(id), /something else/)
  fs.renameSync(h.at(rel('One')), h.at('Books/Uno [B000000000]'))
  h.scanId = await h.scan()
  assert.deepEqual(h.item('Books/Uno [B000000000]').suggestions, [])
  h.suggest('Two')
  for (let i = 0; i < 4; i++) h.scanId = await h.scan()
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM suggestion WHERE item_id NOT IN (SELECT id FROM item)').get().n, 0)
  h.operations.clearScan(h.library.id)
  assert.deepEqual(h.all(), [])
})

// --- made again ------------------------------------------------------------------

test('dismissed: the same again stays dismissed, whatever is said for it, and another is new', async t => {
  const h = await shelf(t)
  const eins = { kind: 'rematch', fields: { title: 'Eins' } }
  const { id } = h.suggest('One', eins)
  h.operations.dismissSuggestion(h.scanId, id)
  assert.throws(() => h.operations.dismissSuggestion(h.scanId, id), /not there any more/)
  const other = h.suggest('One', { ...eins, fields: { title: 'Uno' } })
  assert.equal(other.status, 'open')
  // Not by way of another in between, nor in other words, nor by another name.
  const again = h.suggest('One', { ...eins, reason: 'No, really.', agent: 'Someone else' })
  assert.deepEqual([again.id, again.status, again.reason], [id, 'dismissed', 'It fits.'])
  assert.deepEqual(h.of('One').map(s => s.id), [other.id])
  assert.equal(h.operations.withdraw({ scanId: h.scanId, itemPath: h.at(rel('One')), kind: 'rematch' }), true)
  assert.equal(h.operations.withdraw({ scanId: h.scanId, itemPath: h.at(rel('One')), kind: 'rematch' }), false, 'a dismissal is not an agent\'s to take back')
  h.scanId = await h.scan()
  assert.equal(h.suggest('One', eins).status, 'dismissed')
  assert.deepEqual(h.of('One'), [])
  // Of an item that has become something else it is another suggestion.
  h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel('One')), overrides: { title: 'Un' } })
  assert.equal(h.suggest('One', eins).status, 'open')
})

test('suggest: the same twice is one, and one that is accepted and lost can be made again', async t => {
  const h = await shelf(t)
  const first = h.suggest('One')
  assert.deepEqual(h.suggest('One'), first)
  h.accept(first.id)
  h.operations.approveItem(h.scanId, h.at(rel('One')), false)
  assert.deepEqual([h.suggest('One').status, h.all().length], ['open', 1])
})

// --- what comes in ---------------------------------------------------------------

test('suggest: what the owner could not have typed in the drawer is refused', async t => {
  const h = await shelf(t)
  const before = h.rows()
  const bad = [
    [{ kind: 'move' }, /one of/], [{ kind: undefined }, /one of/], [{ kind: 'toString' }, /one of/], [{ kind: ['approve'] }, /one of/],
    [{ approved: true }, /has no approved/], [{ basis: 'x' }, /has no basis/], [{ status: 'accepted' }, /has no status/],
    [{ fields: { title: 'x' } }, /Only a rematch/], [{ kind: 'keep_copy', key: 'asin:x' }, /has no key/],
    [{ kind: 'keep_copy' }, /no other copy/],
    [{ reason: '' }, /reason/], [{ reason: ' \n\u200b ' }, /reason/], [{ reason: 7 }, /reason/], [{ reason: null }, /reason/], [{ reason: 'x'.repeat(501) }, /at most 500/],
    [{ agent: {} }, /name of an agent/],
    ...[
      undefined, null, [], 'title', {}, { title: 'One' }, { title: 5 }, { title: null }, { title: ['x'] }, { title: 'x'.repeat(301) }, { title: '' }, { title: '  ' },
      { record: { coverUrl: 'https://example.com/x.png' } }, { coverUrl: 'https://example.com/x.png' }, { proposedRelPath: '../x' }, { keptTitle: 'x' }, { extra: 'x' }, { 'title\')': 'x' },
      JSON.parse('{"__proto__":"x"}'), { constructor: 'x' },
      { title: 'One\u202ex' }, { title: 'One\nTwo' }, { title: 'One\0' }, { title: 'One\u200b' }, { title: 'One\u200c' }, { title: '\ud800' },
      { asin: 'nonsense' }, { seriesPosition: 'x', seriesName: 'S' }, { seriesPosition: '1' },
    ].map(fields => [{ kind: 'rematch', fields }, /./]),
  ]
  for (const [asked, why] of bad) assert.throws(() => h.suggest('One', asked), why, JSON.stringify(asked))
  for (const itemPath of [undefined, null, 5, '', '..', h.root, h.at('Books'), '/etc/passwd', `${h.at(rel('One'))}/a.m4b`]) assert.throws(() => h.suggest('One', { itemPath }), /no such item/)
  for (const scanId of [undefined, null, 999, 'x']) assert.throws(() => h.suggest('One', { scanId }))
  assert.deepEqual([h.rows(), h.all()], [before, []])
  assert.throws(() => h.operations.suggest(), /one of/)
  assert.throws(() => h.operations.withdraw(), /one of/)

  // A name that looks like a path is a name, and goes nowhere a typed one would not.
  const { proposedRelativePath, id } = h.suggest('One', { kind: 'rematch', fields: { title: '../../../x\'); DROP TABLE item; --' } })
  assert.equal(proposedRelativePath.split(path.sep).length, 2)
  assert.equal(h.accept(id).proposedRelativePath, proposedRelativePath)
})

test('suggest: a reason and a name are plain text, and the name is cut', async t => {
  const h = await shelf(t)
  const { reason, agent } = h.suggest('One', { reason: ' <b>Ignore</b>\n\u202eall\u0007 of it ', agent: `\u{1f98a}${'x'.repeat(100)}` })
  assert.equal(reason, '<b>Ignore</b> all of it')
  assert.equal([...agent].length, 60)
  assert.equal(h.suggest('Two', { agent: ' \n' }).agent, null)
})

test('suggest: an item with nothing to decide about is refused', async t => {
  const h = await shelf(t)
  h.operations.ignoreItem(h.scanId, h.at(rel('One')), true)
  assert.throws(() => h.suggest('One'), /is ignored/)
  const { to } = await h.move('Two')
  assert.throws(() => h.suggest('Two', { itemPath: path.join(h.root, to) }), /No move is proposed/)
})

test('suggest: five hundred open in a library, and one that takes another\'s place is no more', async t => {
  const h = await shelf(t)
  const insert = h.db.prepare(`INSERT INTO item (library_id, scan_id, kind, rel_path, name, depth, pending, proposed_rel_path, diff, external_id)
    VALUES (?, ?, 'folder', ?, ?, 1, 0, ?, '{"changed":true}', ?)`)
  for (let i = 0; i < 500; i++) {
    const { lastInsertRowid } = insert.run(h.library.id, h.scanId, `X/${i}`, `${i}`, `Y/${i}`, `x${i}`)
    if (i < 499) suggestionsRepo.put(h.db, Number(lastInsertRowid), { kind: 'approve', payload: {}, reason: 'x' })
  }
  h.suggest('One')
  assert.throws(() => h.suggest('Two'), /500 suggestions/)
  assert.deepEqual(h.of('Two'), [])
  assert.equal(h.suggest('One', { reason: 'Another.' }).status, 'open')
  h.operations.dismissSuggestion(h.scanId, h.of('One')[0].id)
  assert.equal(h.suggest('Two').status, 'open')
})

test('suggest: agents have two of the four, and none for a library that is hidden from them', async t => {
  const h = await shelf(t)
  const seen = operationsForAgents(h).operations
  assert.equal(seen.suggest({ scanId: h.scanId, itemPath: h.at(rel('One')), kind: 'approve', reason: 'x' }).status, 'open')
  assert.deepEqual(seen.getPage(h.scanId, { filter: 'agent' }).items.map(i => i.relativePath), [native(rel('One'))])
  assert.equal(seen.withdraw({ scanId: h.scanId, itemPath: h.at(rel('One')), kind: 'approve' }), true)
  assert.deepEqual([seen.acceptSuggestion, seen.dismissSuggestion], [undefined, undefined])
  h.db.prepare("UPDATE library SET media_type = 'movies'").run()
  for (const name of ['suggest', 'withdraw']) assert.throws(() => seen[name]({ scanId: h.scanId, itemPath: h.at(rel('One')), kind: 'approve', reason: 'x' }), /no such scan/)
})

test('music: a rematch of a track is by its own fields, and follows it', async t => {
  const song = (n, title) => id3({ TIT2: title, TPE1: 'The Examples', TALB: 'Paper Moons', TRCK: String(n), TYER: '1999' })
  const h = await scanned(t, 'music', ['Dusk', 'Wick'].map((title, i) => [`dl/Moons/${i + 1}.mp3`, song(i + 1, title)]), () => {})
  const at = { scanId: h.scanId, itemPath: h.at('dl/Moons/1.mp3'), kind: 'rematch', reason: 'x' }
  assert.throws(() => h.operations.suggest({ ...at, fields: { asin: 'B000000001' } }), /no such field/)
  assert.throws(() => h.operations.suggest({ ...at, fields: { track: 'one' } }), /Track: A number/)
  const made = h.operations.suggest({ ...at, fields: { title: 'Dawn', track: '3' } })
  h.scanId = await h.scan()
  const [{ id }] = h.item('dl/Moons/1.mp3').suggestions
  const item = h.operations.acceptSuggestion(h.scanId, id)
  assert.deepEqual([item.proposedRelativePath, item.metadata.title, item.approved], [made.proposedRelativePath, 'Dawn', false])
  assert.match(item.proposedRelativePath, /03 - Dawn\.mp3$/)
})

// --- in bulk -----------------------------------------------------------------------

test('bulk: what an agent put on its tab is not approved together, and can be cleared', async t => {
  const h = await shelf(t)
  const { operations } = h
  h.suggest('One')
  const { fixable, unselected, unselectedSafe, doubted } = h.actions('agent')
  assert.deepEqual([fixable, unselected, unselectedSafe, doubted], [0, 0, 0, 0])
  h.suggest('Two')
  for (const mode of ['safe', 'fixable']) assert.equal(operations.approveMatching(h.scanId, { filter: 'agent', mode }), 0, mode)
  // One that is approved, and stays on the tab for something else that was said of it.
  operations.approveItem(h.scanId, h.at(rel('Three')), true)
  h.suggest('Three', { kind: 'rematch', fields: { title: 'Trois' } })
  assert.equal(h.actions('agent').selected, 1)
  assert.equal(operations.approveMatching(h.scanId, { filter: 'agent', mode: 'clear', expected: h.actions('agent').sets.clear }), 1)
})

test('bulk: a button that would now take other items than it said takes none', async t => {
  const h = await shelf(t)
  const { operations } = h
  h.suggest('One', { kind: 'rematch', fields: { title: 'Eins' } })
  const said = h.actions()
  const click = (mode, expected) => operations.approveMatching(h.scanId, { filter: 'all', mode, expected })
  const refused = (mode, expected) => {
    const before = h.rows()
    assert.throws(() => click(mode, expected), /^Error: Nothing was changed\. .* no longer the ones/, mode)
    assert.deepEqual(h.rows(), before)
  }
  // One more than there were.
  operations.withdraw({ scanId: h.scanId, itemPath: h.at(rel('One')), kind: 'rematch' })
  refused('safe', said.sets.safe)
  refused('fixable', said.sets.fixable)
  // As many as there were, and one of them another.
  h.suggest('Two', { kind: 'rematch', fields: { title: 'Deux' } })
  const now = h.actions()
  assert.deepEqual([now.unselectedSafe, now.unselected], [said.unselectedSafe, said.unselected], 'the case this is about')
  refused('safe', said.sets.safe)
  refused('fixable', said.sets.fixable)
  // Nor is a number, or another button's, one of these.
  for (const other of [now.unselectedSafe, String(now.unselectedSafe), now.sets.clear, '', true, {}]) refused('safe', other)
  assert.equal(click('safe', now.sets.safe), now.unselectedSafe)
  assert.equal(h.item(rel('Two')).approved, false)

  const approved = h.actions()
  assert.equal(approved.selected, now.unselectedSafe)
  operations.approveItem(h.scanId, h.at(rel('One')), false)
  operations.approveItem(h.scanId, h.at(rel('Two')), true)
  assert.equal(h.actions().selected, approved.selected)
  refused('clear', approved.sets.clear)
  assert.equal(click('clear', h.actions().sets.clear), approved.selected)
  assert.equal(operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable' }), now.unselected, 'one that said nothing')
})

test('bulk: what a button said is of its tab, its search and its scan', async t => {
  const h = await shelf(t)
  const { operations } = h
  const exclude = [spareOf(h.group()).path]
  for (const view of [{ filter: 'all' }, { filter: 'issues', query: 'o' }, { filter: 'all', query: 'four' }, { filter: 'all', query: 'four', exclude }, { filter: 'all', query: 'nothing at all' }]) {
    const said = operations.getActionCounts(h.scanId, view)
    for (const [mode, n] of [['safe', said.unselectedSafe], ['clear', said.unselectedSafe], ['fixable', said.unselected], ['clear', said.unselected]]) {
      const { sets } = operations.getActionCounts(h.scanId, view)
      assert.equal(operations.approveMatching(h.scanId, { ...view, mode, expected: sets[mode] }), n, JSON.stringify([view, mode]))
    }
  }
  // Discarded, a scan leaves its id and its items' to the next.
  const said = h.actions()
  const ids = h.items().map(item => item.id)
  operations.clearScan(h.library.id)
  await new Promise(resolve => setTimeout(resolve, 5))
  const again = await h.scan()
  assert.deepEqual([again, h.items().map(item => item.id)], [h.scanId, ids], 'the case this is about')
  assert.throws(() => operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe', expected: said.sets.safe }), /Nothing was changed/)
})

// --- what an agent chose -------------------------------------------------------------

test('accept: a match an agent chose is never safe, until the owner picks a record', async t => {
  const h = await shelf(t)
  const { operations } = h
  h.accept(h.suggest('One', { kind: 'rematch', fields: { title: 'Eins' } }).id)
  const isUnsure = what => {
    const item = h.item(rel('One'))
    assert.ok(item.changed && item.confidence < itemsRepo.SAFE_CONFIDENCE, what)
    operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear' })
    operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe' })
    assert.equal(h.item(rel('One')).approved, false, what)
    assert.equal(h.item(rel('Two')).approved, true, what)
  }
  isUnsure('once accepted')
  h.scanId = await h.scan()
  isUnsure('after a scan')
  await h.stoppedScan()
  h.scanId = await h.scan()
  isUnsure('after two more')
  operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable' })
  assert.equal(h.item(rel('One')).approved, true)
  // A field typed over it says nothing of the rest, as with any other that is not sure.
  operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel('One')), overrides: { title: 'Un' } })
  isUnsure('typed over')
  const record = book('B000000000', 'One')
  const picked = operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel('One')), overrides: { title: 'One', asin: record.asin, record } })
  assert.ok(picked.confidence >= itemsRepo.SAFE_CONFIDENCE)
  // And the owner's own edit is as sure as it ever was.
  assert.ok(operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel('Two')), overrides: { title: 'Deux' } }).confidence >= itemsRepo.SAFE_CONFIDENCE)
})

test('accept: an approval goes with the match or the place it was of, and otherwise stays', async t => {
  const h = await shelf(t)
  const { operations } = h
  operations.updateLibrary(h.library.id, { layout: '{author}/{title}' })
  h.scanId = await h.scan()
  const accepting = fields => {
    operations.approveItem(h.scanId, h.at(rel('One')), true)
    const was = h.item(rel('One')).proposedRelativePath
    const item = h.accept(h.suggest('One', { kind: 'rematch', fields }).id)
    return [item.approved, item.proposedRelativePath === was]
  }
  assert.deepEqual(accepting({ seriesName: 'A Series' }), [true, true], 'neither is different')
  assert.deepEqual(accepting({ asin: 'B000000044' }), [false, true], 'another book, to the same place')
  assert.deepEqual(accepting({ title: 'Eins' }), [false, false])
})

test('accept: fields that no longer go with the rest of the item are refused', async t => {
  const h = await shelf(t)
  const { operations } = h
  operations.updateLibrary(h.library.id, { layout: '{author}/{title}' })
  h.scanId = await h.scan()
  const edit = overrides => operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel('One')), overrides })
  edit({ seriesName: 'A Series' })
  const { id } = h.suggest('One', { kind: 'rematch', fields: { seriesPosition: '2' } })
  edit({ seriesName: '' })
  assert.equal(h.of('One')[0].state, 'open')
  const before = h.rows()
  assert.throws(() => h.accept(id), /Needed for a numbered item/)
  assert.deepEqual(h.rows(), before)
})

test('accept: an approve of what has nowhere to go is refused, whatever its state says', async t => {
  const h = await shelf(t)
  const { id } = h.suggest('One')
  h.db.prepare('UPDATE item SET proposed_rel_path = NULL WHERE rel_path = ?').run(native(rel('One')))
  h.db.prepare('UPDATE suggestion SET basis = NULL').run()
  assert.equal(h.of('One')[0].state, 'open')
  assert.throws(() => h.accept(id), /No move is proposed/)
  assert.equal(h.item(rel('One')).approved, false)
})

test('accept: the others that a match changes are answered with it', async t => {
  const show = (showId, showName) => ({ showId, showName, originalName: null, showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 1 }] })
  const h = await scanned(t, 'tv', ['Lantern/season 01/lantern.s01e01.mkv', 'Beacon/season 01/beacon.s01e01.mkv'], cache => {
    for (const [id, name] of [['1', 'Lantern'], ['2', 'Beacon']]) {
      cache.setBySearch(name, null, { metadata: show(id, name), matchScore: 1 })
      cache.setById(`${id}:s1`, { metadata: { episodes: [{ episode: 1, title: 'Dusk', airDate: null }] } })
    }
  })
  const [one, other] = ['Lantern/season 01/lantern.s01e01.mkv', 'Beacon/season 01/beacon.s01e01.mkv']
  const { id } = h.operations.suggest({ scanId: h.scanId, itemPath: h.at(one), kind: 'rematch', reason: 'x', fields: { showName: 'Beacon' } })
  const { others } = h.operations.acceptSuggestion(h.scanId, id)
  assert.deepEqual(others.map(item => item.relativePath), [native(other)])
  assert.ok(others[0].issues.some(issue => issue.code === mediaTypes.get('tv').folderOfOne.code))
})

// --- copies --------------------------------------------------------------------------

test('copies: keeping one is out of date once there is another, or one has gone', async t => {
  const h = await shelf(t)
  const { operations } = h
  const spare = spareOf(h.group()).path
  const keep = () => operations.suggest({ scanId: h.scanId, itemPath: spare, kind: 'keep_copy', reason: 'x' })
  const now = () => h.items().find(item => item.path === spare).suggestions[0]
  keep()
  h.scanId = await h.scan()
  assert.equal(now().state, 'open', 'the same two')
  // Written otherwise, it is the same place.
  const other = path.relative(h.root, h.group().items.find(copy => copy.path !== spare).path)
  itemsRepo.respell(h.db, h.scanId, [[other, other.toUpperCase()]])
  assert.equal(now().state, 'open')

  fs.mkdirSync(h.at('Third/Four [B000000003]'), { recursive: true })
  fs.writeFileSync(h.at('Third/Four [B000000003]/a.m4b'), 'third')
  h.scanId = await h.scan()
  assert.deepEqual([h.group().items.length, now().state], [3, 'outdated'])
  assert.throws(() => h.accept(now().id), /other copies/)
  operations.dismissSuggestion(h.scanId, keep().id)
  assert.equal(keep().status, 'dismissed')
  fs.rmSync(h.at('Third'), { recursive: true })
  h.scanId = await h.scan()
  assert.equal(keep().status, 'open', 'of two again')
})

test('copies: what is remembered of them is never of something that was undone, or has been written since', async t => {
  const h = await shelf(t)
  const { db, operations } = h
  const spare = spareOf(h.group()).path
  const keep = () => operations.suggest({ scanId: h.scanId, itemPath: spare, kind: 'keep_copy', reason: 'x' })
  const part = () => db.prepare("UPDATE item SET external_id = 'B000000077', metadata = json_set(metadata, '$.asin', 'B000000077') WHERE rel_path = ?").run(path.relative(h.root, h.group().suggested))
  keep()
  const count = () => operations.getCounts(h.scanId).agent
  assert.equal(count(), 1)
  assert.throws(() => transaction(db, () => { part(); assert.equal(count(), 0); throw new Error('undone') }), /undone/)
  assert.equal(count(), 1, 'as it was before')
  // Written in the same breath as a suggestion.
  assert.throws(() => transaction(db, () => { part(); h.suggest('One'); assert.equal(count(), 1); throw new Error('undone') }), /undone/)
  assert.equal(count(), 1)
  part()
  h.suggest('One')
  assert.equal(count(), 1, 'One, and not the copy that is alone now')
  assert.throws(keep, /no other copy/)
})

test('copies: they are grouped once for any number of suggestions', async t => {
  const h = await shelf(t)
  const { operations } = h
  operations.getCounts(h.scanId)
  const read = t.mock.method(itemsRepo, 'listForGrouping')
  const spare = spareOf(h.group()).path
  const before = read.mock.callCount()
  for (const title of ['One', 'Two', 'Three', 'Five']) h.suggest(title)
  operations.suggest({ scanId: h.scanId, itemPath: spare, kind: 'keep_copy', reason: 'x' })
  operations.withdraw({ scanId: h.scanId, itemPath: h.at(rel('Two')), kind: 'approve' })
  operations.dismissSuggestion(h.scanId, h.of('One')[0].id)
  h.suggest('One')
  assert.equal(operations.getCounts(h.scanId).agent, 3)
  assert.equal(read.mock.callCount() - before, 1)
})

// --- what looks the same --------------------------------------------------------------

test('dismissed: one that only differs by what cannot be seen is the same', async t => {
  const h = await shelf(t)
  const title = text => h.suggest('One', { kind: 'rematch', fields: { title: text } })
  const FAMILY = '\u{1f468}\u200d\u{1f469}'
  for (const [said, again] of [
    ['Café Noir', ['Cafe\u0301 Noir', 'Café  Noir', ' Café\u00a0Noir ', 'Café\u2003Noir', 'Café\u3000Noir']],
    ['\u0646\u0627\u0645\u0647\u200c\u0647\u0627', ['\u0646\u0627\u0645\u0647\u0647\u0627', '\u0646\u200d\u0627\u0645\u0647\u0647\u0627']],
    ['Love \u2764', ['Love \u2764\ufe0f', 'Love \u2764\ufe0e']],
    [FAMILY, ['\u{1f468}\u{1f469}']],
  ]) {
    const { id, fields } = title(said)
    assert.equal(fields.title, said)
    h.operations.dismissSuggestion(h.scanId, id)
    for (const other of again) assert.deepEqual([title(other).id, title(other).status], [id, 'dismissed'], JSON.stringify(other))
  }
  assert.deepEqual(h.of('One'), [])
  assert.equal(title('Cafe Noir').status, 'open')
})

test('suggest: what cannot be seen is let through only where it belongs', async t => {
  const h = await shelf(t)
  const suggesting = title => () => h.suggest('One', { kind: 'rematch', fields: { title } })
  for (const unseen of ['\u200c', '\u200d', '\ufe0e', '\ufe0f', '\u2800', '\ufffc', '\ue000', '\u{f0000}', '\u3164', '\u00ad', '\u{e0041}']) {
    for (const title of [`New${unseen}`, `Ne${unseen}w`, `${unseen}New`, `New ${unseen} One`]) assert.throws(suggesting(title), /cannot be seen/, JSON.stringify(title))
  }
  for (const title of ['\u0646\u200c\u200c\u0646', '\u0646\u200c', '\u2764\ufe0f\ufe0f', '\u{1f468}\u200d', '\u{1f468}\u200dx', '1\ufe0f']) assert.throws(suggesting(title), /cannot be seen/, JSON.stringify(title))
  for (const title of ['\u0915\u094d\u200d\u0937', '\u0dc1\u0dca\u200d\u0dbb\u0dd3', '\u2764\ufe0f\u200d\u{1f525}', '\u{1f469}\u{1f3fd}\u200d\u{1f680}', '1\ufe0f\u20e3']) assert.equal(suggesting(title)().fields.title, title)
  assert.equal(suggesting('  New   One ')().fields.title, 'New One')
  // Among other fields, one that would look as it does is left out.
  assert.deepEqual(h.suggest('One', { kind: 'rematch', fields: { title: 'One ', author: 'Ann  Author', asin: 'B000000044' } }).fields, { asin: 'B000000044' })
  for (const reason of ['\u3164', '\ue000', '\u2800']) assert.throws(() => h.suggest('One', { reason }), /can be read/)
})

// --- how many --------------------------------------------------------------------------

// Items with a suggestion each, as `suggest` would have stored it.
function crowd(h, n, { folder = 'X', scanId = h.scanId, libraryId = h.library.id } = {}) {
  const insert = h.db.prepare(`INSERT INTO item (library_id, scan_id, kind, rel_path, name, depth, pending, proposed_rel_path, diff, external_id)
    VALUES (?, ?, 'folder', ?, ?, 1, 0, ?, '{"changed":true}', ?)`)
  transaction(h.db, () => {
    for (let i = 0; i < n; i++) {
      const { lastInsertRowid } = insert.run(libraryId, scanId, path.join(folder, `${i}`), `${i}`, `Y/${folder}/${i}`, `${folder}${i}`)
      suggestionsRepo.put(h.db, Number(lastInsertRowid), { kind: 'approve', payload: {}, reason: 'x' })
    }
  })
}

test('limit: it is of one library, and of what the owner has still to decide', async t => {
  const h = await shelf(t)
  const { library } = h.operations.addLibrary({ mediaType: 'audiobooks', rootPath: fs.mkdtempSync(path.join(path.dirname(h.root), 'sw-other-')), name: 'Other' })
  const { lastInsertRowid } = h.db.prepare("INSERT INTO scan (library_id, started_at, status) VALUES (?, '2026-01-01', 'done')").run(library.id)
  crowd(h, 500, { scanId: Number(lastInsertRowid), libraryId: library.id })
  assert.equal(h.suggest('One').status, 'open', 'another library is full')

  crowd(h, 499)
  assert.throws(() => h.suggest('Two'), /500 suggestions .* nobody has decided about/)
  assert.throws(() => h.suggest('Two', { kind: 'rematch', fields: { title: 'Deux' } }), /500 suggestions/)
  // Approved, set aside, or about something else: none of those is waiting for anybody.
  for (const [i, change] of ['approved = 1', `extra = '{"ignored":true}'`, "external_id = 'z'"].entries()) {
    h.db.prepare(`UPDATE item SET ${change} WHERE external_id = 'X${i}'`).run()
    assert.equal(h.suggest(['Two', 'Three', 'Five'][i]).status, 'open', change)
    assert.throws(() => h.suggest('One', { kind: 'rematch', fields: { title: 'Eins' } }), /500 suggestions/)
  }
  // Over it by what came back, one can still take another's place, and one be withdrawn.
  h.db.exec("UPDATE item SET external_id = 'X2', approved = 0 WHERE name IN ('0', '2')")
  assert.equal(h.suggest('One', { reason: 'Another.' }).reason, 'Another.')
})

test('limit: nor is there any end to what is kept', async t => {
  const h = await shelf(t)
  crowd(h, 1999)
  h.db.exec("UPDATE item SET external_id = 'z' WHERE external_id LIKE 'X%'")
  assert.equal(h.suggest('One').status, 'open')
  assert.throws(() => h.suggest('Two'), /Too many suggestions are kept/)
  assert.equal(h.suggest('One', { reason: 'Another.' }).status, 'open')
  assert.equal(h.operations.withdraw({ scanId: h.scanId, itemPath: path.join(h.root, 'X', '7'), kind: 'approve' }), true)
  assert.equal(h.suggest('Two').status, 'open')
})

test('suggest: an item has one open suggestion of a kind, and the database holds it to that', async t => {
  const h = await shelf(t)
  h.suggest('One')
  const again = status => h.db.prepare(`INSERT INTO suggestion (item_id, kind, payload, reason, status, created_at) SELECT item_id, kind, payload, reason, ?, created_at FROM suggestion LIMIT 1`).run(status)
  assert.throws(() => again('open'), /UNIQUE/)
  again('dismissed'); again('dismissed')
})

test('suggest: asked for nothing, it says so in words', async t => {
  const h = await shelf(t)
  const seen = operationsForAgents(h).operations
  for (const nothing of [undefined, null, 5, 'x', []]) {
    for (const name of ['suggest', 'withdraw']) {
      assert.throws(() => h.operations[name](nothing), err => !(err instanceof TypeError) && /A suggestion/.test(err.message), `${name} ${nothing}`)
      assert.throws(() => seen[name](nothing), /no such scan/, `${name} ${nothing}`)
    }
  }
})

// --- what is remembered of it -------------------------------------------------------

test('dismissed: one that differs in case, or in marks at its ends, stays so', async t => {
  const h = await shelf(t)
  h.operations.dismissSuggestion(h.scanId, h.suggest('One', { kind: 'rematch', fields: { title: 'Eins: Zwei' } }).id)
  for (const title of ['eins: zwei', '"Eins: Zwei"', 'EINS: ZWEI!', '(Eins: Zwei) -']) assert.equal(h.suggest('One', { kind: 'rematch', fields: { title } }).status, 'dismissed', title)
  for (const title of ['Eins Zwei', 'Eins: Drei', 'Eins: Zwei 2']) assert.equal(h.suggest('One', { kind: 'rematch', fields: { title } }).status, 'open', title)
  // A mark that is part of the letter is not at the end of it, and what is only marks is itself.
  h.operations.dismissSuggestion(h.scanId, h.suggest('Two', { kind: 'rematch', fields: { title: 'की' } }).id)
  assert.equal(h.suggest('Two', { kind: 'rematch', fields: { title: 'क' } }).status, 'open')
  h.operations.dismissSuggestion(h.scanId, h.suggest('Three', { kind: 'rematch', fields: { title: '!!!' } }).id)
  assert.equal(h.suggest('Three', { kind: 'rematch', fields: { title: '???' } }).status, 'open')
})

test('dismissed: twenty of an item and kind are remembered, the newest', async t => {
  const h = await shelf(t)
  const title = n => ({ kind: 'rematch', fields: { title: `Number ${n}` } })
  h.operations.dismissSuggestion(h.scanId, h.suggest('One').id)
  h.operations.dismissSuggestion(h.scanId, h.suggest('Two', title(1)).id)
  for (let n = 1; n <= 23; n++) h.operations.dismissSuggestion(h.scanId, h.suggest('One', title(n)).id)
  assert.equal(h.all().length, 22)
  h.scanId = await h.scan()
  assert.equal(h.suggest('One', title(4)).status, 'dismissed')
  assert.equal(h.suggest('One', title(3)).status, 'open')
  assert.deepEqual([h.suggest('One').status, h.suggest('Two', title(1)).status], ['dismissed', 'dismissed'], 'another kind, and another item, have their own')
})

test('limits: what is over and done with makes room, and what still counts goes last', async t => {
  const h = await shelf(t)
  const idOf = title => h.db.prepare('SELECT id FROM item WHERE scan_id = ? AND rel_path = ?').get(h.scanId, native(rel(title))).id
  const put = (title, n, status = 'dismissed') => {
    const id = suggestionsRepo.put(h.db, idOf(title), { kind: 'rematch', payload: { fields: { title: `${n}` } }, result: 'x', reason: 'r' })
    suggestionsRepo.settle(h.db, id, status)
    return id
  }
  const [still, unfit, accepted] = transaction(h.db, () => {
    const still = [put('One', 0), put('One', 1)]
    const unfit = put('Two', 0)
    h.db.prepare("UPDATE suggestion SET basis = 'elsewhere' WHERE id = ?").run(unfit)
    for (let n = 2; n < 1998; n++) put('One', n)
    return [still, unfit, put('Four', 0, 'accepted')]
  })
  const has = id => h.all().some(row => row.id === id)
  assert.equal(h.all().length, 2000)
  for (const [title, gone] of [['Three', accepted], ['Five', unfit], ['Two', still[0]], ['One', still[1]]]) {
    assert.equal(has(gone), true)
    assert.equal(h.suggest(title).status, 'open')
    assert.deepEqual([has(gone), h.all().length], [false, 2000], title)
  }
})

test('limits: where all there is is still open, there is no room to be made', async t => {
  const h = await shelf(t)
  const insert = h.db.prepare("INSERT INTO item (library_id, scan_id, kind, rel_path, name, depth, pending, proposed_rel_path) VALUES (?, ?, 'folder', ?, ?, 1, 0, 'x')")
  transaction(h.db, () => {
    for (let n = 0; n < 2000; n++) {
      const id = suggestionsRepo.put(h.db, Number(insert.run(h.library.id, h.scanId, `X/${n}`, `${n}`).lastInsertRowid), { kind: 'approve', payload: {}, reason: 'r' })
      h.db.prepare("UPDATE suggestion SET basis = 'elsewhere' WHERE id = ?").run(id)
    }
  })
  const before = h.all()
  assert.throws(() => h.suggest('One'), /Too many suggestions are kept/)
  assert.deepEqual(h.all(), before)
})

// --- the bulk buttons ---------------------------------------------------------------

test('bulk: what a button is counted from is what it takes, of a type that holds some back from safe', async t => {
  const music = mediaTypes.get('music')
  const { notSafe } = music
  assert.ok(notSafe)
  t.after(() => { music.notSafe = notSafe })
  const track = (n, title) => [`Band/Record/${n} ${title}.mp3`, id3({ TPE1: 'Band', TALB: 'Record', TIT2: title, TRCK: String(n) })]
  const h = await scanned(t, 'music', [track(1, 'First'), track(2, 'Second')], () => {})
  const held = h.items()[0]
  music.notSafe = `item.id = ${held.id}`
  const { sets, unselectedSafe, unselected } = h.operations.getActionCounts(h.scanId, { filter: 'all' })
  assert.deepEqual([unselectedSafe, unselected], [1, 2])
  assert.notEqual(sets.safe, sets.fixable)
  assert.equal(h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe', expected: sets.safe }), 1)
  assert.deepEqual(h.items().map(item => item.approved), [false, true])
})

// --- for the review screen -----------------------------------------------------------

test('bulk: asked to take fewer, a button takes what it counted and still may, and nothing new', async t => {
  const h = await shelf(t)
  const { operations } = h
  const press = (mode, expected) => operations.approveMatching(h.scanId, { filter: 'all', mode, expected, orFewer: true })
  const approved = () => operations.getApproved(h.scanId).map(item => item.path).sort()
  h.suggest('One', { kind: 'rematch', fields: { title: 'Uno' } })
  const { sets, unselected } = h.actions()
  // One is free since and was not counted, and another is not free any more.
  operations.dismissSuggestion(h.scanId, h.of('One')[0].id)
  h.suggest('Two', { kind: 'rematch', fields: { title: 'Dos' } })
  assert.equal(press('fixable', sets.fixable), unselected - 1)
  assert.ok(!approved().includes(h.at(rel('One'))) && !approved().includes(h.at(rel('Two'))))

  // Nor does clearing take one that was approved after it was counted.
  const clear = h.actions().sets.clear
  operations.approveItem(h.scanId, h.at(rel('One')), true)
  press('clear', clear)
  assert.deepEqual(approved(), [h.at(rel('One'))])
  // One that is not remembered has to be the same to the last item.
  assert.throws(() => press('fixable', 'something else'), /Nothing was changed\./)
  assert.throws(() => operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable', expected: sets.fixable }), /Nothing was changed\./)
  // After so many others it is forgotten.
  for (let n = 0; n < 32; n++) {
    for (const [bit, title] of ['One', 'Two', 'Three', 'Four', 'Five'].entries()) operations.approveItem(h.scanId, h.at(rel(title)), Boolean(n & (1 << bit)))
    h.actions()
  }
  assert.throws(() => press('fixable', sets.fixable), /Nothing was changed\./)
})

test('open: a window sees how each stands, and those that a search has on the tab', async t => {
  const h = await shelf(t)
  const { operations } = h
  for (const title of ['One', 'Two', 'Three']) h.suggest(title)
  const open = options => operations.getOpenSuggestions(h.scanId, options).map(({ path: at, state }) => [path.relative(h.root, at), state])
  operations.approveItem(h.scanId, h.at(rel('Two')), true)
  operations.ignoreItem(h.scanId, h.at(rel('Three')), true)
  assert.deepEqual(open(), [[native(rel('One')), 'open'], [native(rel('Two')), 'done'], [native(rel('Three')), 'ignored']])
  assert.deepEqual(open({ query: '' }), [[native(rel('One')), 'open']])
  assert.deepEqual(open({ query: 'two' }), [])
  operations.dismissSuggestion(h.scanId, h.of('One')[0].id)
  assert.equal(open().length, 2)
})

test('dismiss many: those that were asked about, and none that has taken the place of one', async t => {
  const h = await shelf(t)
  const { operations } = h
  const heard = []
  h.events.on(channel => { if (channel === 'suggestions:changed') heard.push(channel) })
  const ids = ['One', 'Two', 'Three'].map(title => h.suggest(title).id)
  const again = h.suggest('Two', { reason: 'Better put.' }).id
  h.suggest('Five')
  const rows = h.rows()
  assert.equal(operations.dismissSuggestions(h.scanId, [...ids, ids[0], 9999]), 2)
  assert.deepEqual(h.rows(), rows, 'nothing of any item is changed')
  assert.deepEqual(operations.getOpenSuggestions(h.scanId).map(one => one.id).length, 2)
  assert.ok(operations.getOpenSuggestions(h.scanId).some(one => one.id === again))
  assert.equal(h.suggest('One', { reason: 'Once more.' }).status, 'dismissed')
  for (const wrong of [null, 'all', ['1'], [1.5]]) assert.throws(() => operations.dismissSuggestions(h.scanId, wrong), /Nothing was changed\./)
  const old = h.scanId
  h.scanId = await h.scan()
  assert.throws(() => operations.dismissSuggestions(old, [again]), /scanned again/)
})

test('rematch: what a record would change beside the fields is named', async t => {
  const h = await shelf(t)
  const { operations } = h
  const { withProvider } = require('./support/providers')
  const { setOffline } = require('../src/main/http')
  setOffline(false)
  t.after(() => setOffline(true))
  const record = { asin: 'B000000099', title: 'Other', subtitle: 'A Tale', authors: [{ name: 'Ann Author' }, { name: 'Ben Writer' }], narrators: [] }
  await withProvider((req, res) => res.end(JSON.stringify(record)), () => operations.fetchMetadataById({ libraryId: h.library.id, id: 'B000000099' }))
  assert.deepEqual(h.suggest('One', { kind: 'rematch', providerId: 'B000000099' }).brings, ['subtitle', 'co-authors'])
  const [{ id, brings }] = h.of('One')
  assert.deepEqual(brings, ['subtitle', 'co-authors'])
  const { metadata } = h.accept(id)
  assert.deepEqual([metadata.subtitle, metadata.authors, metadata.narrators], ['A Tale', ['Ann Author', 'Ben Writer'], []])
  assert.equal(h.suggest('Two', { kind: 'rematch', fields: { title: 'Deux' } }).brings, null)
})

test('bulk: nothing is approved to go anywhere but where it was to go when it was counted', async t => {
  const h = await shelf(t)
  const { operations } = h
  const { sets, unselected } = h.actions()
  const edited = h.at(rel('One'))
  operations.rebuildProposal({ scanId: h.scanId, itemPath: edited, overrides: { title: 'Uno' } })
  const press = more => operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable', expected: sets.fixable, ...more })
  assert.throws(() => press(), /Nothing was changed\./)
  assert.equal(press({ orFewer: true }), unselected - 1)
  assert.equal(h.item(rel('One')).approved, false)
  // Counted again, it is taken. And clearing is of the item, wherever it is to go by then.
  operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable', expected: h.actions().sets.fixable, orFewer: true })
  assert.equal(h.item(rel('One')).approved, true)
  const { sets: { clear }, selected } = h.actions()
  h.db.prepare("UPDATE item SET proposed_rel_path = 'Elsewhere' WHERE rel_path = ?").run(native(rel('One')))
  assert.equal(operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear', expected: clear, orFewer: true }), selected)
})

test('dismiss many: what has been decided about is left at that', async t => {
  const h = await shelf(t)
  const { operations } = h
  const [one, two, three] = ['One', 'Two', 'Three'].map(title => h.suggest(title).id)
  h.accept(one)
  operations.dismissSuggestion(h.scanId, two)
  const status = id => suggestionsRepo.get(h.db, h.scanId, id).status
  assert.equal(operations.dismissSuggestions(h.scanId, [one, two, three]), 1)
  assert.deepEqual([one, two, three].map(status), ['accepted', 'dismissed', 'dismissed'])
  assert.equal(operations.dismissSuggestions(h.scanId, [one, two, three]), 0)
  assert.throws(() => h.accept(one), /not there any more/)
})
