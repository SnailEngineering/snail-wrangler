const test = require('node:test')
const assert = require('node:assert/strict')

const { standing, openingFilter, bulkButtons } = require('../src/shared/review.mjs')

const item = (over = {}) => ({ pending: false, metadata: { title: 'Heat' }, issues: [], lookupError: null, ...over })
const issue = { code: 'shelved', severity: 'info', label: 'On a shelf' }

test('review: only an identified item can be called correctly filed', () => {
  assert.equal(standing(item()), 'correct')
  assert.equal(standing(item({ metadata: null })), 'unidentified')
  assert.equal(standing(item({ metadata: null, issues: [issue] })), 'unidentified')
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
