const test = require('node:test')
const assert = require('node:assert/strict')
const {
  NO_PROGRESS, walked, walkStarted, lookedUp, lookupsDone, forgotten, progressFor,
} = require('../src/shared/progress.mjs')

const BOOKS = { scanId: 10, scan: { enriching: true, cancelled: false, analysed: 0, discovered: 5 } }
const FILMS = { scanId: 11, scan: { enriching: false, cancelled: false, analysed: 3, discovered: 3 } }

test('progress: another library working is not shown on the open one', () => {
  let state = walked(NO_PROGRESS, { libraryId: 1, message: 'Walking\u2026' })
  state = lookedUp(state, { libraryId: 1, scanId: 10, done: 2, total: 5 })
  assert.deepEqual(progressFor(state, 2, FILMS), { scanProgress: null, enrichProgress: null, scanInfo: FILMS.scan })

  state = lookupsDone(state, { libraryId: 1, scanId: 10, cancelled: true, enriching: false, analysed: 2 })
  assert.equal(progressFor(state, 2, FILMS).scanInfo.cancelled, false, 'nor its "stopped early"')
  assert.equal(progressFor(state, 1, BOOKS).scanInfo.cancelled, true)
})

test('progress: a library left and opened again is where it had got to', () => {
  const state = lookedUp(NO_PROGRESS, { libraryId: 1, scanId: 10, done: 2, total: 5 })
  assert.deepEqual(progressFor(state, 1, BOOKS).enrichProgress, { done: 2, total: 5 })
})

test('progress: the last word of a replaced run is not about the scan that replaced it', () => {
  const state = lookupsDone(NO_PROGRESS, { libraryId: 1, scanId: 9, cancelled: true, enriching: false })
  assert.equal(progressFor(state, 1, BOOKS).scanInfo.cancelled, false)
})

test('progress: lookups that finish before their scan is opened are finished when it is', () => {
  const state = lookupsDone(NO_PROGRESS, { libraryId: 1, scanId: 10, enriching: false, analysed: 5 })
  const shown = progressFor(state, 1, BOOKS)
  assert.equal(shown.enrichProgress, null)
  assert.equal(shown.scanInfo.enriching, false)
  assert.equal(shown.scanInfo.analysed, 5)
})

test('progress: a discarded scan says nothing about the next one to get its id', () => {
  let state = lookupsDone(NO_PROGRESS, { libraryId: 1, scanId: 10, cancelled: true, enriching: false })
  state = lookedUp(state, { libraryId: 2, scanId: 11, done: 1, total: 3 })
  state = forgotten(state, 1)
  assert.equal(progressFor(state, 1, BOOKS).scanInfo.cancelled, false)
  assert.deepEqual(progressFor(state, 2, FILMS).enrichProgress, { done: 1, total: 3 }, 'only that library is forgotten')
})

test('progress: a new walk starts from nothing, and nothing open shows nothing', () => {
  const state = walkStarted(walked(NO_PROGRESS, { libraryId: 1, progress: 1 }), 1)
  assert.deepEqual(progressFor(state, 1, null), { scanProgress: null, enrichProgress: null, scanInfo: null })
})
