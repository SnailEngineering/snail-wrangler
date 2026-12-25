const test = require('node:test')
const assert = require('node:assert/strict')

const { standing, openingFilter, bulkButtons, movesPage, undoFailed, interruptedNotice, lookupsNotice, moveStatus } = require('../src/shared/review.mjs')

const item = (over = {}) => ({ pending: false, metadata: { title: 'Heat' }, issues: [], lookupError: null, ...over })
const issue = { code: 'shelved', severity: 'info', label: 'On a shelf' }

test('review: only an identified item can be called correctly filed', () => {
  assert.equal(standing(item()), 'correct')
  assert.equal(standing(item({ metadata: null })), 'unidentified')
  assert.equal(standing(item({ metadata: null, issues: [issue] })), 'unidentified')
})

test('review: what a scan could not ask about is said in plain words, and nothing is where it asked about all', () => {
  const said = scan => lookupsNotice(scan, 'track', 'tracks')
  for (const scan of [null, {}, { kept: 0, later: 0, gaveUp: false }]) assert.equal(said(scan), null)
  assert.equal(said({ kept: 1600, later: 0, gaveUp: true }), `${(1600).toLocaleString()} tracks could not be looked up and keep their earlier match. The provider was not answering, so this scan stopped asking. Scanning again asks about the rest.`)
  assert.equal(said({ kept: 1, later: 0, gaveUp: false }), '1 track could not be looked up and keeps its earlier match. Scanning again asks about the rest.')
  assert.equal(said({ kept: 0, later: 40, gaveUp: false }), '40 tracks were left for the next scan, since one scan asks about only so many again, and keep their earlier match until then. Scanning again asks about the rest.')
  assert.match(said({ kept: 0, later: 0, gaveUp: true }), /^The provider was not answering/)
})

test('review: waiting and failing are not the same as finding nothing', () => {
  assert.equal(standing(item({ metadata: null, pending: true })), 'pending')
  assert.equal(standing(item({ metadata: null, lookupError: 'timed out', issues: [issue] })), 'unfixable')
})

test('review: a move to approve and a duplicate come first', () => {
  assert.equal(standing(item({ issues: [issue] }), { canFix: true }), 'fixable')
  assert.equal(standing(item({ metadata: null }), { standDown: true }), 'duplicate')
  assert.equal(standing(item({ issues: [issue] })), 'unfixable')
})

test('review: what is only a remark leaves an item correctly filed, and nothing else does', () => {
  const said = (...codes) => item({ issues: codes.map(code => ({ code, severity: 'info', label: code })) })
  const remarks = ['special']
  assert.equal(standing(said('special'), { remarks }), 'correct')
  assert.equal(standing(said('special', 'stale'), { remarks }), 'unfixable')
  assert.equal(standing(said('special')), 'unfixable', 'a type that says nothing of it')
  assert.equal(standing({ ...said('special'), lookupError: 'timed out' }, { remarks }), 'unfixable')
  assert.equal(standing({ ...said('special'), metadata: null }, { remarks }), 'unidentified')
  assert.equal(standing(said('special'), { remarks, blocked: true }), 'unfixable')
  assert.equal(standing(said('special'), { remarks, canFix: true }), 'fixable')
})

test('review: which issues are remarks is each type\'s to say, and none is one that leaves something unsettled', () => {
  const mediaTypes = require('../src/main/media')
  const { mediaTypeList } = require('../src/main/session')
  assert.deepEqual(Object.fromEntries(mediaTypeList().map(type => [type.id, type.remarks])), {
    audiobooks: [], movies: [], tv: ['special', 'multi_episode', 'episode_in_parts'],
    music: ['tags_only', 'multi_disc', 'box_set', 'various_artists', 'live', 'remaster'],
  })
  for (const { remarks = [] } of mediaTypes.list()) {
    for (const code of ['stale', 'wrong_title', 'no_year', 'no_track_title', 'no_episode_title']) assert.ok(!remarks.includes(code), code)
  }
})

test('review: a scan opens on what needs a decision', () => {
  assert.equal(openingFilter({ issues: 3, no_match: 2 }), 'issues')
  assert.equal(openingFilter({ issues: 0, no_match: 2 }), 'no_match')
  assert.equal(openingFilter({ issues: 0, no_match: 0 }), 'all')
  assert.equal(openingFilter(), 'all')
})

test('review: the bulk buttons say how many items they act on, seen or not', () => {
  const { approve, unapprove } = bulkButtons({ unselected: 1812, selected: 1 }, { filterLabel: 'Needs attention', search: 'heat' })
  assert.equal(approve.label, 'Approve all matching (1,812)')
  assert.equal(approve.title, 'Approves 1,812 items in “Needs attention” matching “heat”, including any further down the list')
  assert.equal(unapprove.label, 'Unapprove all matching (1)')
  assert.match(unapprove.title, /^Unapproves 1 item in /)
})

test('review: a bulk button with nothing to do, or no count yet, cannot be pressed', () => {
  for (const actions of [{ unselected: 0, selected: 0 }, null]) {
    const { approve, unapprove } = bulkButtons(actions)
    assert.deepEqual([approve.label, approve.disabled], ['Approve all matching', true])
    assert.equal(unapprove.disabled, true)
  }
})

test('review: every move of a large batch can be reached, a page at a time', () => {
  const moves = Array.from({ length: 3214 }, (_, i) => ({ relativePath: `Old/${i}`, proposedRelativePath: `New/${i}` }))
  const seen = []
  const { pages } = movesPage(moves)
  for (let page = 0; page < pages; page++) seen.push(...movesPage(moves, { page }).rows)
  assert.deepEqual(seen, moves)
  const last = movesPage(moves, { page: 999 })
  assert.deepEqual([last.page, last.from, last.to, last.total], [32, 3201, 3214, 3214])
})

test('review: moves are found by where they are or where they go', () => {
  const moves = [
    { relativePath: 'heat', proposedRelativePath: 'Heat (1995)' },
    { relativePath: 'Ame\u0301lie', proposedRelativePath: 'Am\u00e9lie (2001)' },
  ]
  assert.deepEqual(movesPage(moves, { query: ' 1995 ' }).rows, [moves[0]])
  assert.deepEqual(movesPage(moves, { query: 'am\u00e9lie' }).rows, [moves[1]])
  const none = movesPage(moves, { query: 'zzz', page: 4 })
  assert.deepEqual([none.rows, none.from, none.to, none.total, none.pages], [[], 0, 0, 0, 1])
})

test('review: a Windows path is found with either slash', () => {
  const moves = [{ relativePath: 'Old\\heat', proposedRelativePath: 'Heat (1995)' }]
  assert.equal(movesPage(moves, { query: 'old/heat' }).total, 1)
  assert.equal(movesPage(moves, { query: 'old\\heat' }).total, 1)
})

test('review: a failed undo says that some of it may have happened', () => {
  assert.equal(undoFailed('disk full.'),
    'The undo did not finish (disk full). Anything already put back stays put back, and Move history shows what is left.')
})

test('review: the button that moves files says how many', () => {
  const { fixButton } = require('../src/shared/review.mjs')
  assert.deepEqual(fixButton(1812), { label: 'Fix 1,812 items', disabled: false })
  assert.deepEqual(fixButton(1), { label: 'Fix 1 item', disabled: false })
  assert.deepEqual(fixButton(0), { label: 'Fix 0 items', disabled: true })
  assert.deepEqual(fixButton(3, 2), { label: 'Fix 1 item', disabled: false }, 'less what is still being looked up')
  assert.deepEqual(fixButton(2, 2), { label: 'Fix 0 items', disabled: true })
})

test('review: a batch cut short is described by what became of its items', () => {
  assert.equal(interruptedNotice(null), null)
  assert.equal(interruptedNotice({ moved: 2, notMoved: 1, split: 0, unknown: 0 }),
    'A batch of moves in this library was cut short: 2 items had been moved; 1 item had not, and is where it was. Move history lists them. What was moved can be undone there.')
  assert.equal(interruptedNotice({ moved: 0, notMoved: 0, split: 0, unknown: 3 }),
    'A batch of moves in this library was cut short: 3 items could not be told either way. Move history lists them.')
})

test('review: a move with no outcome is unfinished until it has been checked', () => {
  assert.equal(moveStatus({ status: 'planned' }), 'unfinished')
  assert.equal(moveStatus({ status: 'planned', reason: 'not known: …' }), 'not known')
  assert.equal(moveStatus({ status: 'moved', reason: 'x' }), 'moved')
})

test('review: a kept copy with another in its way is never called correctly filed', () => {
  assert.equal(standing({ metadata: {}, issues: [] }, { blocked: true }), 'unfixable')
})

test('review: an undo cut short says what was put back and what was not', () => {
  const none = { moved: 0, notMoved: 0, split: 0, unknown: 0 }
  assert.equal(interruptedNotice({ ...none, undo: { undone: 2, split: 0, kept: 1, unknown: 0 } }),
    'An undo in this library was cut short: 2 items had been put back; 1 item had not. What was not put back can still be undone in Move history.')
  assert.match(interruptedNotice({ ...none, moved: 1, undo: { undone: 1, split: 0, kept: 0, unknown: 0 } }), /^A batch of moves.*An undo in this library.*put back\.$/)
  assert.match(interruptedNotice({ ...none, undo: { undone: 0, split: 1, kept: 0, unknown: 0 } }), /put back without some of its companion files\./)
})

test('review: an ignored item is that before anything else', () => {
  assert.equal(standing({ ignored: true, pending: true }, { canFix: true, standDown: true }), 'ignored')
})

test('standingInputs: an item stood down, set aside or in no need of a move is not fixable', async () => {
  const { standingInputs } = await import('../src/shared/review.mjs')
  const item = { path: '/l/a', changed: true, proposedPath: '/l/b', ignored: false }
  const all = (over, more) => Object.values(standingInputs({ ...item, ...over }, more))
  assert.deepEqual(Object.keys(standingInputs(item)), ['canFix', 'standDown', 'blocked'])
  assert.deepEqual(all(), [true, false, false])
  assert.deepEqual(all({ ignored: true }), [false, false, false])
  assert.deepEqual(all({ changed: false }), [false, false, false])
  assert.deepEqual(all({ proposedPath: null }), [false, false, false])
  const suppressed = new Set(['/l/a'])
  assert.deepEqual(all({}, { suppressed, duplicate: { isKeeper: false, occupied: true } }), [false, true, false])
  assert.deepEqual(all({}, { suppressed, duplicate: { isKeeper: true, occupied: true } }), [false, false, true])
  assert.deepEqual(all({ changed: false }, { duplicate: { isKeeper: true, occupied: true } }), [false, false, false])
})

// --- what agents suggest ---------------------------------------------------------

const review = require('../src/shared/review.mjs')

test('review: who suggests something is only ever what it calls itself', () => {
  const said = asked => { const { before, name, after } = review.suggestionLead(asked); return `${before} ${name ? `“${name}” ` : ''}${after}` }
  assert.equal(said({ kind: 'approve', agent: 'Claude Code' }), 'An agent calling itself “Claude Code” suggests approving this move. Its reason:')
  assert.equal(said({ kind: 'rematch', agent: 'Snail Wrangler' }), 'An agent calling itself “Snail Wrangler” suggests other details for this item. Its reason:')
  assert.equal(said({ kind: 'keep_copy', agent: null }), 'An agent that gave no name suggests keeping this copy. Its reason:')
  for (const mark of '"“”„‟«»「」＂') assert.equal(review.suggestionLead({ kind: 'approve', agent: `a${mark}b` }).name, "a'b", mark)
})

test('review: a button says what it does, and what it leaves', () => {
  assert.deepEqual(['approve', 'rematch', 'keep_copy'].map(review.acceptLabel), ['Approve this move', 'Use this match', 'Keep this copy'])
  assert.deepEqual(['approve', 'rematch', 'keep_copy'].map(review.acceptNote), [
    'Nothing is moved until you press Fix.', 'This does not approve the move. You do that afterwards.', 'The other copies lose any approval they have. Nothing is deleted.',
  ])
})

test('review: a suggestion that cannot be accepted says why, of every kind and state', () => {
  for (const kind of ['approve', 'rematch', 'keep_copy']) {
    assert.equal(review.suggestionNote({ kind, state: 'open' }), null)
    assert.match(review.suggestionNote({ kind, state: 'waiting' }), /still being looked up/)
    assert.match(review.suggestionNote({ kind, state: 'ignored' }), /You are ignoring this item/)
    assert.match(review.suggestionNote({ kind, state: 'outdated' }), /cannot be accepted any more\.$/)
    assert.match(review.suggestionNote({ kind, state: 'gone' }), /taken this back or put something else in its place/)
  }
  assert.equal(review.suggestionNote({ kind: 'approve', state: 'done' }), 'You have approved this move already.')
  assert.equal(review.suggestionNote({ kind: 'keep_copy', state: 'done' }), 'This is the copy being kept already.')
  // Done is not a no, and there is nothing left of one that has gone.
  assert.deepEqual(['open', 'waiting', 'ignored', 'outdated', 'done', 'gone'].filter(review.canDismiss), ['open', 'waiting', 'ignored', 'outdated'])
})

test('review: a match that is used says whether there is a move to approve', () => {
  const moving = { changed: true, proposedPath: '/a', approved: false }
  assert.match(review.acceptedNote('rematch', moving), /The move is not approved yet/)
  assert.match(review.acceptedNote('rematch', { ...moving, approved: true }), /and the move is approved/)
  assert.match(review.acceptedNote('rematch', { ...moving, changed: false }), /There is no move to approve/)
  assert.match(review.acceptedNote('rematch', moving, { stoodDown: true }), /one of several copies/)
})

test('review: what was accepted is said of the item as it is, and not as it was then', () => {
  const moving = { changed: true, proposedPath: '/a', approved: false }
  assert.equal(review.acceptedNote('approve', { ...moving, approved: true }), 'Approved. Nothing is moved until you press Fix.')
  assert.equal(review.acceptedNote('approve', moving), 'You approved this here. It is not approved any more.')
  assert.equal(review.acceptedNote('keep_copy', moving), 'This is the copy being kept now.')
  assert.equal(review.acceptedNote('keep_copy', moving, { isKept: false }), 'You chose this copy here. It is not the one being kept any more.')
  assert.equal(review.acceptedNote('rematch', { ...moving, approved: true }, { isUsed: false }), 'You used this match here. The item has other details now.')
})

test('review: a list goes on for as long as there is one more, whatever has left it', () => {
  const page = (n, total) => ({ items: Array.from({ length: n }, (_, i) => i), total })
  const grown = (...asked) => { const { items, total } = review.grownBy(...asked); return [items.length, total] }
  assert.deepEqual(grown(page(61, 200), 60, 60), [60, 200])
  assert.deepEqual(grown(page(60, 120), 60, 60), [60, 120])
  assert.deepEqual(grown(page(61, 120), 60, 60), [60, 121], 'one that is on show has left')
  assert.deepEqual(grown(page(61, 100), 60, 60), [60, 121], 'many have')
  assert.deepEqual(grown(page(0, 59), 60, 60), [0, 60])
})

test('review: what a record brings is named, and that it brings something always said', () => {
  assert.equal(review.broughtNote(null), null)
  assert.equal(review.broughtNote([]), 'The rest of that record comes with it.')
  assert.equal(review.broughtNote(['subtitle']), 'The rest of that record comes with it, and changes the subtitle.')
  assert.equal(review.broughtNote(['subtitle', 'narrators', 'co-authors']), 'The rest of that record comes with it, and changes the subtitle, narrators and co-authors.')
})

test('review: what has come in is counted where showing it would show it', () => {
  const items = ['/b', '/d'].map((path, i) => ({ path, suggestions: [{ id: i + 1 }] }))
  const open = [{ id: 1, path: '/b' }, { id: 3, path: '/d' }, { id: 4, path: '/a' }, { id: 5, path: '/c' }, { id: 6, path: '/e' }, { id: 7, path: '/c', state: 'waiting' }].map(one => ({ state: 'open', ...one }))
  const count = more => review.suggestionsUnseen(open, { items, seen: new Set(), ...more })
  assert.equal(count(), 1, 'of an item that is on show')
  assert.equal(count({ agentTab: true }), 4)
  assert.equal(count({ agentTab: true, before: true }), 3, 'what is further up has not been read yet')
  assert.equal(count({ agentTab: true, after: true }), 3)
  assert.equal(count({ agentTab: true, seen: new Set([4, 5, 6]) }), 1, 'nor is what the search leaves out')
  assert.deepEqual(review.unseenNote(1), { text: '1 suggestion from an agent has come in since this list was read.', action: 'Show it' })
  assert.deepEqual(review.unseenNote(1200), { text: '1,200 suggestions from an agent have come in since this list was read.', action: 'Show them' })
})

test('review: the bulk buttons say what is held out of them, and when they did less than they said', () => {
  assert.equal(review.leftOutNote({ doubted: 0 }), null)
  assert.equal(review.leftOutNote(null), null)
  assert.deepEqual(review.leftOutNote({ doubted: 2 }), {
    label: '2 left out, doubted by an agent',
    title: '2 items are left out of these buttons, because an agent says they are matched wrongly. Show what it suggests.',
  })
  assert.equal(review.bulkOutcome('fixable', 5, 5), null)
  assert.equal(review.bulkOutcome('safe', 4, 5), 'Approved 4 of the 5 items counted. The other one has changed since, and was left alone.')
  assert.equal(review.bulkOutcome('clear', 0, 2), 'Unapproved 0 of the 2 items counted. The other 2 have changed since, and were left alone.')
  assert.match(bulkButtons({ unselected: 0 }, { byOne: true }).approve.title, /one at a time/)
})

test('review: dismissing them all is asked about by number', () => {
  assert.deepEqual(review.dismissAllQuestion(12, 'x'), {
    title: 'Dismiss 12 suggestions?', label: 'Dismiss 12 suggestions',
    text: 'They are all that are open now for items matching “x”. One that comes in after this question is not dismissed.',
  })
  assert.match(review.dismissAllQuestion(1).text, /^It is the only one open now\./)
})
