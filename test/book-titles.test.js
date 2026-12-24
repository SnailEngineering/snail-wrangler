const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { scanned } = require('./support/scanned')
const { openDrawer, rescanned, native } = require('./support/drawer')
const audiobooks = require('../src/main/media/audiobooks')
const itemsRepo = require('../src/main/db/repo/items')
const { shortTitle, acceptableTitles } = require('../src/main/media/audiobooks/audnexus')
const { preflight } = require('../src/main/preflight')

// How much of a title a book's folder gets. The records are made up, in the shapes
// Audible was seen to send: a franchise before the colon, the volume in the title
// and not in the series, a subtitle that is no part of the title, and a series named
// "Lamplight: Legends" or "Lamplight : The Next Watch (abridged)".

const FLAT = '{author}/{title}{ [asin]}'
const record = (title, more = {}) => ({ asin: 'B000000001', title, subtitle: null, authors: ['Ann Author'], narrators: [], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus', ...more })
const series = (seriesName, seriesPosition = null) => ({ seriesName, seriesPosition })
const proposed = (metadata, { folder = 'x', pattern } = {}) => {
  const relativePath = path.join('Ann Author', folder)
  const item = { path: path.join('/lib', relativePath), relativePath, segments: ['Ann Author', folder], folderName: folder, ...audiobooks.fieldsFromName(folder) }
  return audiobooks.propose(item, metadata, '/lib', { matchScore: 0.8, pattern })
}
const named = (...args) => path.basename(proposed(...args).proposedRelativePath)

// --- what is kept, and what is cut ---------------------------------------------

test('title: a franchise and a volume are not cut from the title between them', () => {
  const two = record('LAMPLIGHT: THE HARBOUR WARS, VOLUME #2', { subtitle: 'Ann Keeper: The Rise and Fall', ...series('Lamplight : The Next Watch (abridged)', '') })
  assert.equal(named(two), 'LAMPLIGHT - THE HARBOUR WARS, VOLUME #2 [B000000001]')
  assert.equal(named({ ...two, ...series(null) }), 'LAMPLIGHT - THE HARBOUR WARS, VOLUME #2 [B000000001]')
})

test('title: what precedes the colon is no title where it is the series, or part of its name', () => {
  for (const name of ['Lamplight', 'Lamplight: Legends', 'Lamplight : The Next Watch (abridged)', 'The Lamplight Series', 'LAMPLIGHT']) {
    assert.equal(shortTitle(record('Lamplight: Heir to the Harbour', series(name, '4'))), 'Lamplight: Heir to the Harbour', name)
    assert.equal(shortTitle(record('Lamplight: Heir to the Harbour', { subtitle: 'Heir to the Harbour', ...series(name, '4') })), 'Lamplight: Heir to the Harbour', name)
  }
  assert.equal(shortTitle(record('Lamplight: The Long Watch: Last Oil', series('Lamplight: Legends'))), 'Lamplight: The Long Watch: Last Oil')
  assert.equal(shortTitle(record('Звезда: Долгая ночь', series('Звезда'))), 'Звезда: Долгая ночь')
  assert.equal(shortTitle(record('Harbour: A Tale of Lamps', series('Lamplight'))), 'Harbour')
})

test('title: what names no book is still cut', () => {
  for (const tail of ['A Novel', 'The Sunday Times Bestseller', 'Unabridged', '(Unabridged)', '20th Anniversary Edition', 'A Lamplight Novel', 'Book Four of the Lamplight Saga', 'Lamplight, Book 4', 'Book 4', 'Volume Four']) {
    assert.equal(shortTitle(record(`Lamplight: ${tail}`, series('Lamplight', '4'))), 'Lamplight', tail)
    assert.equal(shortTitle(record(`Harbour: ${tail}`, series('Lamplight', '4'))), 'Harbour', tail)
  }
  assert.equal(shortTitle(record('Heir to the Harbour: Lamplight Legends', series('Lamplight: Legends'))), 'Heir to the Harbour')
  for (const title of ['Harbour: The Boats of World War II', 'Harbour: The Book I Never Wrote', 'Harbour: There Is No One', 'Harbour: The First 25 Years']) assert.equal(shortTitle(record(title)), 'Harbour', title)
})

test('title: a dash or brackets do not cut, and a subtitle only where it is set apart', () => {
  assert.equal(shortTitle(record('Lamplight - The Harbour Wars, Volume 2')), 'Lamplight - The Harbour Wars, Volume 2')
  assert.equal(shortTitle(record('Return to Harbour', { subtitle: 'Harbour' })), 'Return to Harbour')
  assert.equal(shortTitle(record('Harbour (A Tale)', { subtitle: 'A Tale' })), 'Harbour')
  assert.equal(shortTitle(record('Harbour, A Tale', { subtitle: 'A Tale' })), 'Harbour')
  assert.equal(shortTitle(record('Harbour: Lamplight Legends', { subtitle: 'Harbour' })), 'Harbour')
})

test('title: two volumes of one work are never given the same folder', () => {
  const numbers = [['1', '2'], ['One', 'Two'], ['I', 'II']]
  const nouns = ['Volume ', 'VOLUME ', 'Vol. ', 'Vol.', 'vol ', 'Volume #', 'Volume No. ', 'Part ', 'Pt. ', 'Book ', 'Book #', 'Episode ', 'Teil ', 'Tome ', '#', 'No. ', '']
  const shapes = [n => n, n => `${n}, The Harbour Wars`, n => `The Harbour, ${n}, The Wars`, n => `The Harbour Wars, ${n}`, n => `The Harbour Wars (${n})`, n => `The Wars: ${n}`, n => `${n}: The Wars`, n => `${n} (Unabridged)`, n => `${n} of 3`, n => `${n} of the Harbour Wars`]
  let asked = 0
  for (const noun of nouns) for (const pair of numbers) for (const shape of shapes) {
    // A numeral alone is one only where it is all there is.
    if (!noun && shape !== shapes[0]) continue
    if (/^(#|No\. )$/.test(noun) && pair[0] !== '1') continue
    for (const separator of [': ', ' - ', ' ']) for (const seriesName of [null, 'Lamplight', 'Lamplight: Legends', 'Other']) for (const positions of [[null, null], ['1', '2'], ['7', '7']]) {
      for (const pattern of [undefined, '{author}/{title}']) for (const folded of [false, true]) {
        // Where the provider says it is the subtitle, "Book 1 of the Harbour Wars" is one.
        if (folded && shape === shapes.at(-1)) continue
        const [one, two] = pair.map((n, i) => {
          const tail = shape(noun + n)
          return record(`Lamplight${separator}${tail}`, { asin: null, subtitle: folded ? tail : null, ...series(seriesName, positions[i]) })
        })
        assert.notEqual(proposed(one, { pattern }).proposedRelativePath, proposed(two, { pattern }).proposedRelativePath, JSON.stringify([one, pattern]))
        asked++
      }
    }
  }
  assert.ok(asked > 10000)
  assert.notEqual(shortTitle(record('Lamplight: Books 1-3', series('Lamplight', '1'))), 'Lamplight', 'three books are not the first')
})

test('title: a folder that has the words after the colon keeps the whole title', () => {
  const metadata = record('Lamplight: Heir to the Harbour')
  assert.equal(named(metadata), 'Lamplight [B000000001]')
  for (const folder of ['LamplightHeirtotheHarbour_ep6', 'Heir to the Harbour', 'Lamplight 3 Heir Harbour']) assert.equal(named(metadata, { folder }), 'Lamplight - Heir to the Harbour [B000000001]', folder)
  // Once it is there, it stays there.
  const again = proposed(metadata, { folder: 'Lamplight - Heir to the Harbour [B000000001]' })
  assert.equal(again.diff.changed, false)
})

// --- folders already filed --------------------------------------------------------

test('title: a folder already right is left alone, and one cut wrongly is offered its title', () => {
  const same = (metadata, folder, pattern) => assert.equal(proposed(metadata, { folder, pattern }).diff.title, false, folder)
  const book = record('Harbour: Book Four', series('Lamplight', '4'))
  for (const pattern of [undefined, FLAT]) {
    same(book, 'Harbour [B000000001]', pattern)
    same(book, 'Harbour - Book Four [B000000001]', pattern)
    same(record('Harbour: Book Four of the Lamplight Saga'), 'Harbour [B000000001]', pattern)
    same(record('Harbour: The Future of Lamps'), 'Harbour [B000000001]', pattern)
    same(record('Lamplight: The Harbour Wars, Volume #2'), 'Lamplight - The Harbour Wars, Volume 2 [B000000001]', pattern)
  }
  for (const metadata of [record('Lamplight: The Harbour Wars, Volume 2'), record('Lamplight: Heir to the Harbour, Volume 2', series('Lamplight')), record('Lamplight: Volume 2')]) {
    const { diff, proposal } = proposed(metadata, { folder: 'Lamplight [B000000001]' })
    assert.equal(diff.title, true, metadata.title)
    assert.equal(proposal.confidence, 1, 'the match is as sure as it was')
  }
  // Only its title is wrong, which no bulk action takes.
  assert.equal(proposed(record('Lamplight: Volume 2'), { folder: 'Lamplight [B000000001]' }).diff.cosmetic, true)
  assert.deepEqual(acceptableTitles(record('Lamplight: Volume 2')), ['Lamplight: Volume 2', 'Lamplight: Volume 2'])
  same(record('Tidewater: Harbour Lane, Book 4', series('Harbour Lane')), 'Tidewater [B000000001]')
})

test('title: one too long for a folder is refused, and not cut short', () => {
  const metadata = record(`Lamplight: ${'Harbour '.repeat(32)}Volume 2`)
  const { proposal } = proposed(metadata)
  assert.match(path.basename(proposal.proposedPath), /Volume 2 \[B000000001\]$/)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-long-title-'))
  const item = { path: path.join(root, 'x'), proposedPath: path.join(root, path.relative('/lib', proposal.proposedPath)) }
  fs.mkdirSync(item.path)
  const [answer] = preflight([item], { items: [item] }, root, { looksLikeItemFolder: audiobooks.looksLikeItemFolder })
  assert.match(answer.reason, /name is too long for the filesystem/)
})

// --- in the drawer -------------------------------------------------------------------

const shelf = (t, metadata, folder = 'Books/x [B000000001]') => scanned(t, 'audiobooks', [`${folder}/a.m4b`], cache => cache.setById('B000000001', { metadata }))

test('title: an edit of something else does not change how much of it is kept', async t => {
  const X = 'Books/x [B000000001]'
  // Its number becomes the position, which would have made the volume spare.
  const volume = await shelf(t, record('Lamplight: Volume 2'))
  const edited = openDrawer(volume, X).type({ seriesName: 'Lamps', seriesPosition: '2' }).apply()
  assert.equal(edited.proposedRelativePath, native('Ann Author/Lamps/02 - Lamplight - Volume 2 [B000000001]'))
  await rescanned(volume)

  // The series that said what the franchise was goes.
  const heir = await shelf(t, record('Lamplight: Heir to the Harbour', series('Lamplight', '4')))
  assert.equal(openDrawer(heir, X).type({ seriesName: '' }).apply().proposedRelativePath, native('Ann Author/Lamplight - Heir to the Harbour [B000000001]'))
  await rescanned(heir)

  // One picked, and then edited again.
  const other = await shelf(t, record('Harbour'))
  assert.equal(openDrawer(other, X).pick(record('Lamplight: Volume 2', { asin: 'B000000002' })).apply().proposedRelativePath, native('Ann Author/Lamplight - Volume 2 [B000000002]'))
  assert.equal(openDrawer(other, X).type({ seriesName: 'Lamps', seriesPosition: '2' }).apply().proposedRelativePath, native('Ann Author/Lamps/02 - Lamplight - Volume 2 [B000000002]'))
  await rescanned(other)
})

test('title: the words a folder has count in the drawer as they do in a scan', async t => {
  const folder = 'Books/LamplightHeirtotheHarbour [B000000001]'
  const h = await shelf(t, record('Harbour'), folder)
  const picked = openDrawer(h, folder).pick(record('Lamplight: Heir to the Sea Harbour')).apply()
  assert.equal(picked.proposedRelativePath, native('Ann Author/Lamplight - Heir to the Sea Harbour [B000000001]'))
  await rescanned(h)
})

test('title: an edited book keeps its title once it is where it was going', async t => {
  const h = await shelf(t, record('Lamplight: Heir to the Harbour', series('Lamplight', '4')))
  const to = openDrawer(h, 'Books/x [B000000001]').type({ seriesPosition: '5' }).apply().proposedRelativePath
  fs.mkdirSync(path.dirname(h.at(to)), { recursive: true })
  fs.renameSync(h.at('Books/x [B000000001]'), h.at(to))
  h.scanId = await h.scan()
  const [item] = h.items()
  assert.equal(item.edited, true)
  assert.equal(item.changed, false)
})

// --- a book that is only praised, or said to be of a kind -----------------------------

const PRAISE = ['The addictive number one bestseller', 'The #1 New York Times Bestseller', "The gripping, twisty new crime thriller you won't put down", 'An absolutely unputdownable mystery', 'A LitRPG Adventure', 'A Cultivation Fantasy', 'A Progression Fantasy Epic', 'An Epic Fantasy Romance', 'A Cozy Mystery', 'A Novel of Suspense', 'Now a Major Netflix Series', 'Una novela', 'A Novel (Unabridged)']

test('title: what a first book is praised for is cut, though the series has its name', () => {
  const cut = (tail, place, subtitle = null) => shortTitle(record(`Night Weavers: ${tail}`, { subtitle, ...series('Night Weavers', place) }))
  for (const place of ['1', null]) for (const tail of [...PRAISE, 'Roman', 'Kriminalroman', 'Thriller']) for (const subtitle of [null, tail]) assert.equal(cut(tail, place, subtitle), 'Night Weavers', `${tail} ${place}`)
  for (const tail of PRAISE) assert.equal(cut(tail, '4'), 'Night Weavers', tail)
  // As likely the name of a book, unless it is the first, which has the series' own.
  assert.equal(cut('A Winter Romance', '1'), 'Night Weavers')
  for (const place of [null, '4']) assert.equal(cut('A Winter Romance', place), 'Night Weavers: A Winter Romance')
  assert.equal(cut('Roman', '4'), 'Night Weavers: Roman')
  for (const tail of ['The Lost Adventure', 'The Last Mystery', 'The Dragon Epic']) for (const place of ['1', null, '4']) assert.equal(cut(tail, place), `Night Weavers: ${tail}`)
  for (const tail of ['A Harbour Lane Mystery, Book 4', 'Harbour Lane, Book 4: A Novel', 'Harbour Lane: A Novel']) assert.equal(shortTitle(record(`Tidewater: ${tail}`, series('Harbour Lane', '4'))), 'Tidewater', tail)
  assert.equal(cut('Book #1 Bestseller', '4'), 'Night Weavers: Book #1 Bestseller', 'a volume is not a rank')
})

// --- folders filed before --------------------------------------------------------------

const bulk = h => {
  const counts = h.operations.getActionCounts(h.scanId, { filter: 'all' })
  for (const [mode, count] of [['safe', counts.unselectedSafe], ['fixable', counts.unselected]]) {
    h.operations.approveMatching(h.scanId, { filter: 'all', mode })
    assert.equal(h.items().filter(item => item.approved).length, count, `${mode} is as many as it said`)
    h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear' })
  }
  return [counts.safe, counts.fixable]
}

test('title: a folder with the short title keeps it when it has to move', async t => {
  const tower = record('Der Turm: Die lange Nacht', series('Der Turm', '1'))
  const h = await shelf(t, tower, 'Ann Author/Der Turm/Der Turm [B000000001]')
  assert.equal(h.items()[0].proposedRelativePath, native('Ann Author/Der Turm/01 - Der Turm [B000000001]'))
  assert.deepEqual(bulk(h), [1, 1])
  // With neither the short title nor the words, it is given the title.
  assert.equal(named(tower, { folder: 'x' }), '01 - Der Turm - Die lange Nacht [B000000001]')
  assert.equal(named(tower, { folder: 'Die lange Nacht' }), '01 - Der Turm - Die lange Nacht [B000000001]')
  assert.equal(named(record('Der Turm: Band 2', series('Der Turm')), { folder: 'Der Turm' }), 'Der Turm - Band 2 [B000000001]')
})

test('title: a book edited and filed by an earlier version stays where it is', async t => {
  const rel = 'Ann Author/Ash/01 - Ash [B000000001]'
  const h = await shelf(t, record('Ash'), rel)
  for (const metadata of [record('Ash: The Long Night', series('Ash', '1')), record('Ash: Book One of the Long Night', series('Ash', '1'))]) {
    itemsRepo.applyEdit(h.db, h.scanId, native(rel), { externalId: 'B000000001', metadata, confidence: 1, proposedRelPath: native(rel), diff: { changed: false } })
    h.scanId = await h.scan()
    const [item] = h.items()
    assert.deepEqual([item.edited, item.changed, item.proposedRelativePath], [true, false, native(rel)])
    assert.deepEqual(bulk(h), [0, 0])
  }
})

test('title: where only the title differs, no bulk action takes it', async t => {
  const h = await shelf(t, record('Lamplight: Volume 2'), 'Ann Author/Lamplight [B000000001]')
  assert.equal(h.operations.getCounts(h.scanId).title_differs, 1)
  assert.deepEqual(bulk(h), [0, 0])
  // The number's style is another matter, and so is a folder in the wrong place.
  assert.deepEqual(bulk(await shelf(t, record('Ash', series('Fires', '1')), 'Ann Author/Fires/1 - Ash [B000000001]')), [0, 1])
  assert.deepEqual(bulk(await shelf(t, record('Lamplight: Volume 2'), 'Books/Lamplight [B000000001]')), [1, 1])
})

// --- typed by hand ---------------------------------------------------------------------

test('title: one typed by hand is used as it was typed', async t => {
  const X = 'Books/x [B000000001]'
  const h = await shelf(t, record('Ash'))
  const typed = openDrawer(h, X).type({ title: 'Fen: A Tale' }).apply()
  assert.equal(typed.proposedRelativePath, native('Ann Author/Fen - A Tale [B000000001]'))
  await rescanned(h)
  const placed = openDrawer(h, X).type({ seriesName: 'Fen', seriesPosition: '1' }).apply().proposedRelativePath
  assert.equal(placed, native('Ann Author/Fen/01 - Fen - A Tale [B000000001]'))
  fs.mkdirSync(path.dirname(h.at(placed)), { recursive: true })
  fs.renameSync(h.at(X), h.at(placed))
  h.scanId = await h.scan()
  assert.deepEqual([h.items()[0].edited, h.items()[0].changed], [true, false])

  // A record that is picked says what its title is, unless it is typed over.
  const fen = record('Fen: A Novel', { asin: 'B000000002' })
  const over = await shelf(t, record('Ash'))
  assert.equal(openDrawer(over, X).pick(fen).type({ title: 'Fen: Mine' }).apply().proposedRelativePath, native('Ann Author/Fen - Mine [B000000002]'))
  const picked = openDrawer(over, X).pick(fen).apply()
  assert.equal(picked.proposedRelativePath, native('Ann Author/Fen [B000000002]'))
  assert.equal('titleTyped' in picked.metadata, false)
})

// --- other alphabets, and long ones -------------------------------------------------------

test('title: two titles in another alphabet are not the same for being in it', () => {
  for (const [folder, title] of [['Звезда', 'Башня'], ['星の海', '月の塔'], ['バラ', 'ハラ']]) {
    assert.equal(proposed(record(title), { folder: `${folder} [B000000001]` }).diff.title, true, folder)
    assert.equal(proposed(record(`${folder}!`), { folder: `${folder} [B000000001]` }).diff.title, false, folder)
  }
  assert.equal(proposed(record('Café Noir'), { folder: 'Cafe Noir [B000000001]' }).diff.title, false)
  assert.equal(proposed(record('???'), { folder: '!!! [B000000001]' }).diff.title, true)
})

test('title: one of any length is answered at once', () => {
  const started = Date.now()
  for (const unit of [' ', '1 ', '(', 'book ', 'a dark ', ': ']) {
    const long = `${unit.repeat(50000 / unit.length)}x`
    assert.equal(shortTitle(record(`Ash: ${long}`, series(long))), `Ash: ${long}`)
    shortTitle(record('Ash: Embers', { subtitle: long, ...series(long) }))
  }
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`)
})

// --- what each rule is there for ------------------------------------------------------------

test('title: a part of the series\' name is no title, whatever number follows', () => {
  // The folder states the number, and would still be called only "Lamplight".
  assert.equal(shortTitle(record('Lamplight: The Long Watch, Book 2', series('Lamplight: The Long Watch', '2'))), 'Lamplight: The Long Watch, Book 2')
  assert.equal(shortTitle(record('Lamplight: Book 2', series('Lamplight: The Long Watch', '2'))), 'Lamplight: Book 2')
})

test('title: half of the words are enough for a folder to have them, and one of many is not', () => {
  const metadata = record('Lamplight: Heir Apparent Harbour Silver')
  for (const [folder, whole] of [['Lamplight Silver', false], ['Lamplight Heir Silver', true], ['Lamplight Heir Harbour Silver', true]]) {
    assert.equal(shortTitle(metadata, { name: folder }) === metadata.title, whole, folder)
  }
})

test('title: one that is kept is stored as the folder will spell it', async t => {
  const h = await shelf(t, record('Lamplight: Volume 2'))
  const { metadata, proposedRelativePath } = openDrawer(h, 'Books/x [B000000001]').type({ author: 'Bea Writer' }).apply()
  assert.equal(metadata.keptTitle, 'Lamplight - Volume 2')
  // Moved by hand to another place, with the name it was given: it is still that.
  const moved = `Elsewhere/${path.basename(proposedRelativePath)}`
  fs.mkdirSync(h.at('Elsewhere'))
  fs.renameSync(h.at('Books/x [B000000001]'), h.at(moved))
  h.scanId = await h.scan()
  assert.equal(h.items()[0].metadata.keptTitle, 'Lamplight - Volume 2')
})
