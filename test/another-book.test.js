const test = require('node:test')
const assert = require('node:assert/strict')
const { scanned, native } = require('./support/scanned')
const { openDrawer, rescanned } = require('./support/drawer')
const { isAnotherBook } = require('../src/main/media/audiobooks/another-book')

// A folder whose ASIN was found, and is of quite another book. What Audnexus would say
// is in the cache.

const ID = 'B000000001'
const record = (more = {}) => ({ asin: ID, title: 'Quarterly Tax Returns', subtitle: null, authors: ['Zed Ledger'], narrators: [], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus', ...more })
const shelf = (t, name, more) => scanned(t, 'audiobooks', [`${name}/a.m4b`], cache => cache.setById(ID, { metadata: record(more) }))
const codes = item => item.issues.map(issue => issue.code)
const bulk = h => {
  const { safe, fixable } = h.operations.getActionCounts(h.scanId, { filter: 'all' })
  for (const [mode, count] of [['safe', safe], ['fixable', fixable]]) {
    h.operations.approveMatching(h.scanId, { filter: 'all', mode })
    assert.equal(h.operations.getApproved(h.scanId).length, count)
    h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear' })
  }
  return [safe, fixable]
}
const NAME = `Ann Author/Hollow Crown [${ID}]`
const OFFERED = native(`Zed Ledger/Quarterly Tax Returns [${ID}]`)

test('another book: the match stays, is said to be another, and is taken by no bulk action', async t => {
  const h = await shelf(t, NAME)
  for (let i = 0; i < 2; i++) {
    const [item] = h.items()
    assert.equal(item.proposedRelativePath, OFFERED)
    assert.deepEqual(item.issues.filter(issue => issue.code === 'another_book'), [{ code: 'another_book', label: 'The Audible ID is of another book, "Quarterly Tax Returns"', severity: 'warning' }])
    assert.equal(h.operations.getCounts(h.scanId).another_book, 1)
    assert.deepEqual(bulk(h), [0, 0])
    h.scanId = await h.scan()
  }
  // By itself it can be approved, and then it is that book.
  h.operations.approveItem(h.scanId, h.items()[0].path, true)
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.deepEqual(results.map(r => r.status), ['moved'])
  h.scanId = await h.scan()
  assert.deepEqual([h.items()[0].changed, codes(h.items()[0])], [false, []])
})

test('another book: an edit by hand settles it', async t => {
  for (const edit of [{ asin: '' }, { title: 'Hollow Crown', author: 'Ann Author' }, { title: 'Tax Returns of the Quarter' }]) {
    const h = await shelf(t, NAME)
    openDrawer(h, NAME).type(edit).apply()
    assert.ok(!codes(h.items()[0]).includes('another_book'), JSON.stringify(edit))
    assert.equal(bulk(h)[1], h.items()[0].changed ? 1 : 0)
    await rescanned(h)
    assert.ok(!codes(h.items()[0]).includes('another_book'), JSON.stringify(edit))
    assert.equal(bulk(h)[1], h.items()[0].changed ? 1 : 0)
  }
})

test('another book: an edit of neither the ASIN nor the title settles nothing', async t => {
  for (const edit of [{ seriesName: 'Thrones', seriesPosition: '2' }, { author: 'Ann Author' }]) {
    const h = await shelf(t, NAME)
    // Nor in a scan stored before any of this.
    const before = await shelf(t, NAME)
    before.db.prepare("UPDATE item SET extra = json_remove(extra, '$.titleHeld')").run()
    before.db.prepare("DELETE FROM issue WHERE code = 'another_book'").run()
    openDrawer(before, NAME).type(edit).apply()
    assert.deepEqual(bulk(before), [0, 0], JSON.stringify(edit))
    openDrawer(h, NAME).type(edit).apply()
    for (let i = 0; i < 2; i++) {
      assert.ok(h.items()[0].changed && codes(h.items()[0]).includes('another_book'), JSON.stringify(edit))
      assert.deepEqual(bulk(h), [0, 0], JSON.stringify(edit))
      await rescanned(h)
    }
  }
})

test('another book: a row that was looked at is not held for the letters it begins with', async t => {
  // A right one, whose record opens with letters that its folder has not got.
  const seed = cache => cache.setById(ID, { metadata: record({ title: 'Complete Hollow Crown', authors: ['Ann Author'] }) })
  const h = await scanned(t, 'audiobooks', [`Books/Hollow Crown [${ID}]/a.m4b`], seed)
  assert.deepEqual(bulk(h), [1, 1])
  h.db.prepare("UPDATE item SET extra = json_remove(extra, '$.titleHeld')").run()
  assert.deepEqual(bulk(h), [0, 0])
})

test('another book: in a scan stored before this, no bulk action takes one either', async t => {
  const seed = cache => {
    cache.setById(ID, { metadata: record() })
    cache.setById('B000000002', { metadata: record({ asin: 'B000000002', title: "Hollow's Crown: A Novel", authors: ['Ann Author'] }) })
  }
  const h = await scanned(t, 'audiobooks', [`${NAME}/a.m4b`, 'Books/Hollows Crown [b000000002]/a.m4b'], seed)
  assert.deepEqual(bulk(h), [1, 1])
  h.db.prepare("UPDATE item SET extra = json_remove(extra, '$.titleHeld')").run()
  h.db.prepare("DELETE FROM issue WHERE code = 'another_book'").run()
  assert.deepEqual(bulk(h), [1, 1])
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable' })
  assert.ok(h.operations.getApproved(h.scanId)[0].folderName.startsWith('Hollows'))
})

const is = (folderName, more, author = 'Ann Author') => isAnotherBook({ folderName, asin: ID, segments: author ? [author, folderName] : [folderName], notInAuthorFolder: !author }, record(more))

test('another book: names that are the same book however they are put', () => {
  for (const [name, more] of [
    ['Hollow Crown', { title: 'Hollow Crown: A Novel of the Thrones' }],
    ['HollowCrownThronesBook2_ep6', { title: 'Hollow Crown' }],
    ['02 - Hollow Crown', { title: 'The Hollow Crown' }],
    ['Thrones 2', { title: 'Hollow Crown', seriesName: 'Thrones' }],
    ['Zed Ledger', {}],
    ['Zed Ledger - 03', {}],
    ['Book 3', {}], ['Volume Two', {}], ['1984', { title: 'Nineteen Eighty-Four' }], ['Audiobook', {}], ['Unabridged', {}], ['It', {}], ['CD 1', {}], ['[Unabridged]', {}],
    ['New Folder', {}], ['New Folder (2)', {}], ['New folder 3', {}], ['Disc 1', {}], ['Disc1', {}], ['Track 01', {}], ['Track01', {}], ['2019 Release', {}], ['My Audio Book 7', {}], ['The Audiobook', {}], ['MP3 Files 2', {}],
    ['Returns', {}],
    ['', {}],
  ]) assert.equal(is(`${name} [${ID}]`, more), false, name)
})

test('another book: a name that only begins as one that says nothing is a title', () => {
  for (const name of ['Newbook Harbour', 'Album of Storms', 'The Unknown Shore', 'Disc World Nights', 'New Lamps']) assert.equal(is(`${name} [${ID}]`), true, name)
})

test('another book: one in another language is not, unless its author is another too', () => {
  for (const [name, title] of [
    ['Der hohle Kranz und die Nacht', 'Hollow Crown'], ['La silla vacía', 'Hollow Crown'], ['Verwandlung', 'The Hollow Crown'], ['Tron się chwieje', 'Hollow Crown'],
    ['Пустая корона', 'Hollow Crown'], ['うつろな王冠', 'Hollow Crown'], ['Hollow Crown', '空洞的王冠'], ['Hollow Crown', 'Le Trône de nuit'],
  ]) {
    for (const [author, wrong] of [['Ann Author', false], ['Author, Ann', false], ['A. Author', false], [null, false], ['Анна Автор', false], ['Bob Writer', true]]) {
      assert.equal(is(`${name} [${ID}]`, { title, authors: ['Ann Author'] }, author), wrong, `${name} by ${author}`)
    }
  }
  // Two in one, however it is written, and by the same author.
  for (const [name, title] of [['Пустая корона', 'Налоговый отчёт'], ['うつろな王冠', '税務申告'], ['Der leere Thron', 'Die Steuererklärung und ich'], ['Hollow Crown', 'Quarterly Tax Returns']]) {
    assert.equal(is(`${name} [${ID}]`, { title, authors: ['Ann Author'] }), true, name)
  }
  assert.equal(is(`Пустая корона [${ID}]`, { title: 'ПУСТАЯ КОРОНА', authors: ['Bob Writer'] }), false)
})

test('another book: of ten thousand right ones none is held, and of the wrong ones most are', () => {
  let seed = 11
  const any = list => list[(seed = Math.imul(seed, 48271) >>> 1) % list.length]
  const first = 'Hollow Silver Broken Last Winter Burning Forgotten Crimson Quiet Distant Iron Golden Hidden Shattered Endless Midnight Paper Savage'.split(' ')
  const second = 'Crown River Empire Garden Promise Kingdom Soldier Daughter Harbour Machine Letters Mountain Prophecy Witness Orchard Voyage'.split(' ')
  const make = () => any([() => `${any(first)} ${any(second)}`, () => `The ${any(second)}`, () => `${any(second)} of the ${any(first)} ${any(second)}`, () => any(second), () => `A ${any(first)} ${any(second)}`])()
  const spelt = [
    t => t, t => t.toUpperCase(), t => t.toLowerCase().replace(/ /g, ''), t => `${t} (Unabridged)`, t => `0${any([1, 2, 3])} - ${t}`, t => t.replace(/^The |^A /, ''),
    t => `${t.replace(/^The /, '')}, The`, t => `${t.replace(/ /g, '')}_ep7`, t => `Ann Author - ${t}`, t => `${t} - Thrones 3`, t => t.replace(/ /g, '.'), t => t.slice(0, 9),
  ]
  let held = 0
  let caught = 0
  for (let i = 0; i < 10000; i++) {
    const title = make()
    const said = any([title, `${title}: ${make()}`, `${title}: A Novel`])
    if (is(`${any(spelt)(title)} [${ID}]`, { title: said, authors: ['Ann Author'] })) held++
    let other = make()
    while (other.split(' ').some(word => title.includes(word))) other = make()
    if (is(`${any(spelt)(title)} [${ID}]`, { title: other, authors: ['Zed Ledger'] })) caught++
  }
  assert.equal(held, 0)
  assert.ok(caught > 5000, `${caught}`)
})
