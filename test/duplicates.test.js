const test = require('node:test')
const assert = require('node:assert/strict')

let findDuplicates, duplicateInfoFor, duplicateKey
test.before(async () => {
  ;({ findDuplicates, duplicateInfoFor, duplicateKey } = await import('../src/shared/duplicates.mjs'))
})

function book(over = {}) {
  return {
    path: `/lib/${over.relativePath ?? 'x'}`,
    relativePath: over.relativePath ?? 'x',
    asin: null,
    pending: false,
    metadata: null,
    diff: null,
    ...over,
    path: `/lib/${over.relativePath ?? 'x'}`,
  }
}

const meta = (asin, title, author) => ({ asin, title, authors: [author] })
const diff = over => ({ changed: true, author: false, series: false, number: false, asin: false, title: false, ...over })

test('duplicateKey: prefers the Audible ID', () => {
  assert.equal(duplicateKey(book({ metadata: meta('B001', 'T', 'A') })), 'asin:B001')
  assert.equal(duplicateKey(book({ asin: 'B002' })), 'asin:B002')
})

test('duplicateKey: falls back to the fields that identify one of these items', () => {
  // The key is opaque and lives only inside one grouping pass; what matters is
  // that two copies of one book produce the same one. It is built from the
  // fields a type declares now, so the prefix is no longer "title+author".
  assert.equal(
    duplicateKey(book({ metadata: meta(null, "The Emperor's Blades", 'Brian Staveley') })),
    'f:brianstaveley:theemperorsblades'
  )
})

test('duplicateKey: is null without enough to identify the book', () => {
  assert.equal(duplicateKey(book({})), null)
  assert.equal(duplicateKey(book({ metadata: meta(null, 'Title', null) })), null)
})

test('findDuplicates: a book held once is not a duplicate', () => {
  const groups = findDuplicates([
    book({ relativePath: 'A/One', metadata: meta('B001', 'One', 'A') }),
    book({ relativePath: 'A/Two', metadata: meta('B002', 'Two', 'A') }),
  ])
  assert.equal(groups.size, 0)
})

test('findDuplicates: two copies of one ASIN group together', () => {
  const groups = findDuplicates([
    book({ relativePath: 'Books/One [B001]', metadata: meta('B001', 'One', 'A') }),
    book({ relativePath: 'A/One [B001]', metadata: meta('B001', 'One', 'A') }),
  ])
  assert.equal(groups.size, 1)
  assert.equal([...groups.values()][0].items.length, 2)
})

test('findDuplicates: suggests the copy closest to where it belongs', () => {
  const messy = book({ relativePath: 'Books/One [B001]', metadata: meta('B001', 'One', 'A'), diff: diff({ author: true, series: true }) })
  const tidy = book({ relativePath: 'A/One [B001]', metadata: meta('B001', 'One', 'A'), diff: { changed: false } })
  const groups = findDuplicates([messy, tidy])
  assert.equal([...groups.values()][0].suggested, tidy.path)
})

test('findDuplicates: books still being looked up are not grouped', () => {
  const groups = findDuplicates([
    book({ relativePath: 'a', pending: true }),
    book({ relativePath: 'b', pending: true }),
  ])
  assert.equal(groups.size, 0)
})

test('duplicateInfoFor: exactly one copy is the keeper, and the choice can be overridden', () => {
  const messy = book({ relativePath: 'Books/One [B001]', metadata: meta('B001', 'One', 'A'), diff: diff({ author: true }) })
  const tidy = book({ relativePath: 'A/One [B001]', metadata: meta('B001', 'One', 'A'), diff: { changed: false } })
  const groups = findDuplicates([messy, tidy])

  const auto = [messy, tidy].map(b => duplicateInfoFor(b, groups))
  assert.deepEqual(auto.map(i => i.isKeeper), [false, true])
  assert.equal(auto[0].count, 2)
  assert.deepEqual(auto[0].others.map(o => o.path), [tidy.path])

  const chosen = findDuplicates([{ ...messy, keptFor: 'asin:B001' }, tidy])
  const overridden = [messy, tidy].map(b => duplicateInfoFor(b, chosen))
  assert.deepEqual(overridden.map(i => i.isKeeper), [true, false])
})

test('duplicateInfoFor: returns null for a book with no duplicates', () => {
  const only = book({ relativePath: 'A/One [B001]', metadata: meta('B001', 'One', 'A') })
  assert.equal(duplicateInfoFor(only, findDuplicates([only])), null)
})

// --- a second media type --------------------------------------------------

// What the movie type declares, as the renderer receives it.
const MOVIES = { idField: 'tmdbId', dupeFields: ['title', 'year'] }

const film = (over = {}) => ({
  path: `/films/${over.relativePath ?? 'x'}`,
  relativePath: 'x',
  pending: false,
  ...over,
})

test('duplicateKey: a type\'s own id field is what identifies its items', () => {
  assert.equal(
    duplicateKey(film({ metadata: { tmdbId: '27205', title: 'Inception', year: '2010' } }), MOVIES),
    'tmdbId:27205'
  )
  assert.equal(duplicateKey(film({ tmdbId: '27205' }), MOVIES), 'tmdbId:27205',
    'an id read off the folder name counts too')
})

test('duplicateKey: a film with no id falls back to title and year', () => {
  const key = duplicateKey(film({ metadata: { title: 'The Mummy', year: '1999' } }), MOVIES)
  const remake = duplicateKey(film({ metadata: { title: 'The Mummy', year: '2017' } }), MOVIES)
  assert.ok(key)
  assert.notEqual(key, remake, 'a remake is not a duplicate of its original')
})

test('duplicateKey: a film with no year is not grouped by title alone', () => {
  assert.equal(duplicateKey(film({ metadata: { title: 'The Mummy' } }), MOVIES), null)
})

test('findDuplicates: two copies of one film group, and one is suggested', () => {
  const messy = film({
    relativePath: 'Action/Inception.2010.1080p', path: '/films/Action/Inception.2010.1080p',
    metadata: { tmdbId: '27205' }, diff: { changed: true, title: true, location: true },
  })
  const tidy = film({
    relativePath: 'Inception (2010)', path: '/films/Inception (2010)',
    metadata: { tmdbId: '27205' }, diff: { changed: false },
  })

  const groups = findDuplicates([messy, tidy], MOVIES)
  assert.equal(groups.size, 1)
  assert.equal(groups.get('tmdbId:27205').suggested, tidy.path, 'the copy already correct is kept')
})

test('findDuplicates: two different films are not a group', () => {
  const groups = findDuplicates([
    film({ relativePath: 'a', metadata: { tmdbId: '1' } }),
    film({ relativePath: 'b', metadata: { tmdbId: '2' } }),
  ], MOVIES)
  assert.equal(groups.size, 0)
})

test('stoodDown: nothing in a group is offered while another copy is where the kept one would go', async () => {
  const { stoodDown } = await import('../src/shared/duplicates.mjs')
  const m = meta('B001', 'One', 'A')
  const tidy = book({ relativePath: 'A/One [B001]', metadata: m, diff: null })
  const messy = book({ relativePath: 'Books/One [B001]', metadata: m, diff: diff({ author: true }), proposedRelativePath: 'A/One [B001]' })
  const by = items => findDuplicates(items).get('asin:B001')
  assert.deepEqual([by([tidy, messy]).suggested, by([tidy, messy]).occupied], [tidy.path, false])
  const chosen = by([tidy, { ...messy, keptFor: 'asin:B001' }])
  assert.deepEqual([chosen.chosen, chosen.occupied], [messy.path, true])
  assert.deepEqual([...stoodDown([chosen])].sort(), [tidy.path, messy.path].sort())
})

test('findDuplicates: the copy in the way is the one in place however it is capitalised', () => {
  const m = meta('B001', 'One', 'A')
  const tidy = book({ relativePath: 'a/one [B001]', metadata: m, diff: null })
  const messy = book({ relativePath: 'Books/One [B001]', metadata: m, diff: diff({ author: true }), proposedRelativePath: 'A/One [B001]' })
  assert.equal(findDuplicates([messy, tidy]).get('asin:B001').suggested, tidy.path)
})

test('findDuplicates: a big group is not asked about once for every pair in it', () => {
  let reads = 0
  const n = 400
  const copies = Array.from({ length: n }, (_, i) => ({
    ...book({ relativePath: `Books/One ${i}`, metadata: meta('B001', 'One', 'A'), diff: diff({ author: true }) }),
    get proposedRelativePath() { reads++; return 'Books/One 7' },
  }))
  const group = findDuplicates(copies).get('asin:B001')
  assert.equal(group.suggested, '/lib/Books/One 7', 'the one that is where the others would go')
  assert.ok(reads < n * 10, `${reads} reads`)
})

test('duplicateKey: names are told apart in any script, and not by how they are encoded', () => {
  const key = title => duplicateKey(book({ metadata: meta(null, title, 'A') }))
  const same = (a, b) => assert.equal(key(a), key(b), `${a} | ${b}`)
  const apart = (a, b) => assert.notEqual(key(a), key(b), `${a} | ${b}`)
  apart('Live 東京', 'Live 大阪')
  apart('かき', 'がき')
  apart('Том 1', 'Часть 1')
  assert.ok(key('東京'))
  assert.equal(key('★ …'), null)
  for (const title of ['Beyoncé', 'がき', 'Йод', '한글', 'Ænima']) same(title.normalize('NFC'), title.normalize('NFD'))
  same('Beyoncé', 'Beyonce')
  same('Motörhead', 'MOTORHEAD')
  same('Hawaiʻi', "Hawai'i")
  same('Donʼt', 'Don’t')
  same('Brand™', 'Brand')
  same('ＡＢＣ', 'abc')
})

test('findDuplicates: a choice saved under the older spelling of a name is still the choice', () => {
  const copy = (relativePath, more) => book({ relativePath, metadata: meta(null, 'Beyonc\u00e9 Live', 'Ann'), diff: diff({ author: true }), ...more })
  const [group] = findDuplicates([copy('a'), copy('b', { keptFor: 'f:ann:beyonclive' })]).values()
  assert.equal(group.chosen, '/lib/b')
  const [none] = findDuplicates([copy('a'), copy('b', { keptFor: 'f:ann:beyonclive', ignored: true })]).values()
  assert.equal(none.chosen, null)
})

test('findDuplicates: a choice made while the group was divided outlives the division', () => {
  const type = { idField: 'asin' }
  const copy = (path, keptFor) => ({ path, relativePath: path, metadata: { asin: 'X' }, ...(keptFor ? { keptFor } : {}) })
  const chosen = items => [...findDuplicates(items, type).values()][0].chosen
  assert.equal(chosen([copy('a'), copy('b', 'asin:X#interlude')]), 'b')
  assert.equal(chosen([copy('a', 'asin:X#opening'), copy('b', 'asin:X#interlude')]), null, 'said of two, it says nothing')
  assert.equal(chosen([copy('a', 'asin:X'), copy('b', 'asin:X#interlude')]), 'a', 'the group\'s own key comes first')
  assert.equal(chosen([copy('a'), copy('b', 'asin:XY#interlude')]), null)
  assert.equal(chosen([copy('a'), { ...copy('b', 'asin:X#interlude'), ignored: true }]), null)
})

test('duplicateNote: nobody is told to remove a copy without looking at it', async () => {
  const { duplicateNote, duplicateLead } = await import('../src/shared/duplicates.mjs')
  assert.match(duplicateNote(), /Check that they really are the same/)
  assert.match(duplicateNote({ dupeNote: 'Two episodes.' }), /same before.*Two episodes\.$/)
  assert.match(duplicateNote(require('../src/main/media').get('tv')), /holding two episodes is listed beside one holding the first of them/)
  assert.doesNotMatch(duplicateLead({ count: 2, isKeeper: true, occupied: true }), /remove/i)
})
