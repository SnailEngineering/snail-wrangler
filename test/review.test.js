const test = require('node:test')
const assert = require('node:assert/strict')

const { standing, openingFilter } = require('../src/shared/review.mjs')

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
