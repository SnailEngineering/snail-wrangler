const test = require('node:test')
const assert = require('node:assert/strict')
const { credentialView, forgetHint } = require('../src/shared/credentials.mjs')
const mediaTypes = require('../src/main/media')

const field = { id: 'k', label: 'TMDB API key', shared: 'tmdb' }
const set = { id: 'tmdb', set: true, usedBy: ['Films', 'Shows'] }

test('credentials: adding a library asks for no key when there is a shared one', () => {
  const v = credentialView({ field, shared: set, adding: true })
  assert.deepEqual([v.input, v.missing, v.blocked], [false, false, false])
  assert.match(v.hint, /already saved/)
})

test('credentials: replacing a shared key says whose it is', () => {
  assert.match(credentialView({ field, shared: set, source: 'shared' }).hint, /Shared by “Films” and “Shows”. Replacing it changes all/)
  assert.match(forgetHint(set), /“Films” and “Shows” unable/)
})

test('credentials: a key of its own has to be typed, unless it has one', () => {
  assert.equal(credentialView({ field, shared: set, source: 'shared', scope: 'own' }).blocked, true)
  assert.equal(credentialView({ field, shared: set, source: 'shared', scope: 'own', typed: 'x' }).blocked, false)
  assert.equal(credentialView({ field, source: 'own' }).blocked, false)
  assert.match(credentialView({ field, shared: set, source: 'own', scope: 'shared' }).hint, /own key is forgotten/)
})

test('credentials: only a credential is shared, and one name means one key', () => {
  const labels = new Map()
  for (const f of mediaTypes.list().flatMap(t => t.settings).filter(f => f.shared)) {
    assert.equal(f.credential, true, f.id)
    assert.equal(labels.get(f.shared) ?? f.label, f.label)
    labels.set(f.shared, f.label)
  }
  assert.equal(labels.size, 1)
})
