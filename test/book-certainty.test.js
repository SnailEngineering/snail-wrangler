const test = require('node:test')
const assert = require('node:assert/strict')
const { scanned } = require('./support/scanned')
const { rankCandidates } = require('../src/main/match')
const { cleanTitle } = require('../src/main/media/audiobooks/audnexus')
const { isTitled } = require('../src/main/media/audiobooks/title')
const { parseBookFolder, compare } = require('../src/main/media/audiobooks/folder-name')

// When a book found by its title is sure to be the one in the folder, and what a set of
// several books is numbered.

const AUTHOR = 'Ann Author'
const record = (title, more = {}) => ({ asin: 'B000000009', title, subtitle: null, authors: [AUTHOR], narrators: [], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus', ...more })
async function found(t, folder, metadata) {
  const title = cleanTitle(folder)
  const [{ matchScore }] = rankCandidates({ title, author: AUTHOR }, [metadata])
  const h = await scanned(t, 'audiobooks', [`${AUTHOR}/${folder}/a.m4b`], cache => cache.setBySearch(title, AUTHOR, { metadata, matchScore }))
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe' })
  return { safe: h.operations.getApproved(h.scanId).length === 1, item: h.items()[0] }
}

test('certainty: another volume, or a longer title, is offered and never safe', async t => {
  for (const [folder, title, more] of [
    ['Lamplight Book 1', 'Lamplight Book 2'], ['The Harbour Wars Volume 1', 'The Harbour Wars Volume 2'], ['Harbour Tales 01', 'Harbour Tales 10'],
    ['Lamplight', 'Lamplight and Shadow'], ['Lamplight', 'Lamplight: A Study Guide'], ['Lamplight', 'Lamplight', { subtitle: 'Summary and Analysis' }], ['Lamplight', 'Lamplight: Book 2', { seriesName: 'Lamplight', seriesPosition: '2' }],
    ['Lamplight Book 1', 'Lamplight', { seriesName: 'Lamplight', seriesPosition: '2' }],
  ]) {
    const { safe, item } = await found(t, folder, record(title, more))
    assert.ok(item.changed && !safe && item.confidence < 0.9, `${folder} / ${title}: ${item.confidence}`)
  }
})

test('certainty: the same title is, however it is written', async t => {
  for (const [folder, title, more] of [
    ['Lamplight', 'Lamplight'], ['01 - Lamplight', 'Lamplight'], ['TheLongLamplight', 'The Long Lamplight'],
    ['Oathkeeper', 'Oathkeeper: Book Three of the Lamplight Archive', { seriesName: 'The Lamplight Archive', seriesPosition: '3' }],
    ['Harbour Tales 01', 'Harbour Tales 1'], ['Lamplight Book 2', 'Lamplight', { seriesName: 'Lamplight', seriesPosition: '2' }],
    ['Lamplight A Harbour Tale', 'Lamplight', { subtitle: 'A Harbour Tale' }],
  ]) {
    const { safe, item } = await found(t, folder, record(title, more))
    assert.ok(safe, `${folder} / ${title}: ${item.confidence}`)
  }
  assert.equal(isTitled('Long Lamplight (Unabridged)', record('The Long Lamplight')), true)
  assert.equal(isTitled('', record('')), false)
  assert.equal(isTitled('さくら', record('もも')), false)
})

test('a set of several books is numbered as one, and stays so', async t => {
  const set = record('Lamplight Omnibus', { asin: 'B000000001', seriesName: 'Lamplight', seriesPosition: '1-3' })
  const at = `${AUTHOR}/Lamplight/1-3 - Lamplight Omnibus [B000000001]`
  for (const from of [`${AUTHOR}/Lamplight Omnibus [B000000001]`, at, `${AUTHOR}/Lamplight/01 - Lamplight Omnibus [B000000001]`]) {
    const h = await scanned(t, 'audiobooks', [`${from}/a.m4b`], cache => cache.setById('B000000001', { metadata: set }))
    const [item] = h.items()
    assert.equal((item.proposedRelativePath ?? item.relativePath).replaceAll('\\', '/'), at)
    assert.equal(item.changed, from !== at, from)
    if (from === at) assert.deepEqual(item.issues, [])
  }
  assert.deepEqual([parseBookFolder('1-3 - All of It').number, parseBookFolder('01 - 1984').number, parseBookFolder('1-3 - All of It').title], ['1-3', '01', 'All of It'])
  assert.deepEqual(compare(parseBookFolder('01-03 - X'), parseBookFolder('1-3 - X')), { number: false, padding: true, asin: false, title: false })
  assert.equal(compare(parseBookFolder('1 - X'), parseBookFolder('1-3 - X')).number, true)
  assert.equal(cleanTitle('1-3 - All of It'), 'All of It')
})
