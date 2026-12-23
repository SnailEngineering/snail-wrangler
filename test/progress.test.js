const test = require('node:test')
const assert = require('node:assert/strict')
const {
  NO_PROGRESS, walked, walkStarted, lookedUp, lookupsDone, forgotten, progressFor,
  reconciled, interruptedSeen,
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

// --- walks, which go on whichever library is open --------------------------

const { walkStopping, walkSettled, walkRefused, resumed, isWalking, walkStatus, failed, dismissed, outcomeFor } =
  require('../src/shared/progress.mjs')

test('progress: a library is being walked from the click until it settles, open or not', () => {
  let state = walkStarted(NO_PROGRESS, 1)
  assert.deepEqual(walkStatus(state, 1), { label: 'Scanning…', message: 'Starting…' })
  state = walked(state, { libraryId: 1, message: 'Walking library…', progress: 0.05 })
  assert.equal(walkStatus(state, 1).message, 'Walking library…')
  assert.equal(walkStatus(state, 2), null)
  state = walkSettled(walkStarted(state, 2), { libraryId: 1 })
  assert.deepEqual([isWalking(state, 1), isWalking(state, 2)], [false, true], 'only that one is over')
})

test('progress: a walk told to stop says so until it has', () => {
  let state = walkStopping(walked(NO_PROGRESS, { libraryId: 1, message: 'Walking…' }), 1)
  state = walked(state, { libraryId: 1, message: 'Walking on…' })
  assert.equal(walkStatus(state, 1).label, 'Stopping…')
  assert.equal(walkStatus(walkStarted(walkSettled(state, { libraryId: 1 }), 1), 1).label, 'Scanning…')
  assert.equal(walkStopping(NO_PROGRESS, 1), NO_PROGRESS, 'nothing to stop')
})

test('progress: how a walk ended is kept for its own library until dismissed or scanned again', () => {
  const state = walkSettled(walkStarted(NO_PROGRESS, 1), { libraryId: 1, error: 'not mounted' })
  assert.equal(outcomeFor(state, 1).error, 'not mounted')
  assert.equal(outcomeFor(state, 2).error, null)
  assert.equal(outcomeFor(dismissed(state, 1), 1).error, null)
  assert.equal(outcomeFor(walkStarted(state, 1), 1).error, null)
  assert.equal(outcomeFor(forgotten(state, 1), 1).error, null)

  const partial = { folder: 'Heat', found: 1, added: 1 }
  assert.deepEqual(outcomeFor(walkSettled(state, { libraryId: 1, partial }), 1), { error: null, partial })
})

test('progress: a rejected call settles a walk that never began, and repeats nothing', () => {
  const refused = walkRefused(walkStarted(NO_PROGRESS, 1), 1, 'not mounted')
  assert.deepEqual([isWalking(refused, 1), outcomeFor(refused, 1).error], [false, 'not mounted'])
  const seen = dismissed(refused, 1)
  assert.equal(walkRefused(seen, 1, 'not mounted'), seen)
})

test('progress: another failure leaves a walk alone', () => {
  const state = failed(walkStarted(NO_PROGRESS, 1), 1, 'no')
  assert.deepEqual([isWalking(state, 1), outcomeFor(state, 1).error], [true, 'no'])
})

test('progress: a window opened during a walk picks it up from the cards', () => {
  const known = walked(NO_PROGRESS, { libraryId: 2, message: 'Walking…' })
  const state = resumed(known, [{ id: 1, walking: true }, { id: 2, walking: true }, { id: 3, walking: false }])
  assert.deepEqual([1, 2, 3].map(id => isWalking(state, id)), [true, true, false])
  assert.equal(walkStatus(state, 2).message, 'Walking…', 'what was already heard is kept')
})

test('progress: a request overtaken by another on the same library is no longer the latest', () => {
  const { latestCalls } = require('../src/shared/progress.mjs')
  const request = latestCalls()
  const first = request(1)
  const other = request(2)
  const second = request(1)
  assert.deepEqual([first(), second(), other()], [false, true, true])
})

test('progress: a batch cut short is told until it is dismissed, a scan or not', () => {
  const found = { moved: 1, notMoved: 0, split: 0, unknown: 0 }
  let state = resumed(NO_PROGRESS, [{ id: 1, interrupted: found }, { id: 2, interrupted: null }])
  state = reconciled(state, { libraryId: 3, interrupted: found })
  state = walkSettled(walkStarted(state, 1), { libraryId: 1 })
  assert.deepEqual(state.interrupted, { 1: found, 3: found })
  assert.deepEqual(interruptedSeen(state, 1).interrupted, { 3: found })
  assert.deepEqual(forgotten(state, 3).interrupted, { 1: found })
})
