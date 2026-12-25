// The app itself, from its first window to its last: scan, approve, move and
// undo, on temp libraries. What one module does is for test/; this is for what
// only shows once they are joined up. Run with `npm run e2e`.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { launch } = require('./driver')
const { fixture, filesIn, book } = require('./fixtures')
const { readLog } = require('../src/main/executor')

// Longer than any wait inside, which says more about what went wrong.
const LIMIT = { timeout: 120000 }
const card = text => ({ selector: '.item-card', text })
const library = text => ({ selector: '.library-card', text })
const dialog = { selector: '[role=dialog]' }

// Types in the edit drawer's box with that label.
const type = (app, label, value) => app.until(`(() => {
  const box = [...document.querySelectorAll('[role=dialog] label')].find(l => l.firstChild.textContent === ${JSON.stringify(label)})
  if (!box) return false
  const input = box.querySelector('input')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
  input.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`, `the box for ${label}`)

test('a library is added, scanned, moved and put back from its window', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Audio', [
    'Books/One [B000000001]/a.m4b', 'Books/Two [B000000002]/a.m4b', 'Books/Three [B000000003]/a.m4b',
    'Ann Author/Four [B000000004]/a.m4b',
  ])
  f.prepare(({ cache }) => {
    const known = cache('audnexus')
    known.setById('B000000001', { metadata: book('B000000001', 'One', { seriesName: 'Numbers', seriesPosition: '1' }) })
    known.setById('B000000002', { metadata: book('B000000002', 'Two') })
    known.setById('B000000003', { metadata: book('B000000003', 'Three') })
    known.setById('B000000004', { metadata: book('B000000004', 'Four') })
  })
  const before = filesIn(root)
  const app = await launch(f)

  await app.see(/No libraries yet/)
  await app.click('+ Add library')
  await app.click(/Audiobooks/, dialog)
  await app.answer('showOpenDialog', { canceled: false, filePaths: [root] })
  await app.click('Browse', dialog)
  await app.until(`document.querySelector('[aria-label="Library folder"]').value === ${JSON.stringify(root)}`, 'the chosen folder in its box')
  await app.click('Continue', dialog)
  await app.click('Add library', dialog)
  await app.click('Scan library', library('Audiobooks'))

  await app.click('Approve', card('One'))
  await app.see(/1 approved/)
  await app.click('Approve all matching (2)')
  await app.see(/3 approved/)
  await app.click('Unapprove', card('Three'))
  await app.see(/2 approved/)

  await app.click('Fix 2 items')
  await app.see(/Move 2 folders\?/)
  assert.equal(await app.run(`document.querySelectorAll('.confirm-row').length`), 2)
  await app.click('Cancel', dialog)
  await app.until(`!document.querySelector('[role=dialog]')`, 'the dialog closed')
  assert.deepEqual(filesIn(root), before, 'nothing moves until it is confirmed')
  assert.ok(!fs.existsSync(path.join(root, 'moves.log')))

  await app.click('Fix 2 items')
  await app.click('Move 2 folders', dialog)
  await app.see(/Done\s*2\s*moved\s*0\s*skipped/)
  assert.deepEqual(filesIn(root), {
    'Ann Author/Numbers/01 - One [B000000001]/a.m4b': 'Books/One [B000000001]/a.m4b',
    'Ann Author/Two [B000000002]/a.m4b': 'Books/Two [B000000002]/a.m4b',
    'Books/Three [B000000003]/a.m4b': 'Books/Three [B000000003]/a.m4b',
    'Ann Author/Four [B000000004]/a.m4b': 'Ann Author/Four [B000000004]/a.m4b',
  })

  await app.click('Undo 2 moves')
  await app.see(/Confirm revert of 2/)
  assert.equal(readLog(root).filter(e => e.status === 'undone').length, 0, 'the first click only asks')
  await app.click('Confirm revert of 2')
  await app.see(/Reverted 2 of 2 moves/)
  assert.deepEqual(filesIn(root), before)

  await app.click(/^Back to library/)
  await app.see(/4 books/i)
  await app.close()
})

test('a loose film moves as its card says, and is put back after a restart', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Films', ['Heat.1995.1080p.mkv', 'Heat.1995.1080p.en.srt'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'movies', rootPath: root, name: 'Films', options: { foldFlatFiles: true, tmdbApiKey: 'not-a-key' } })
    cache('tmdb').setBySearch('heat', '1995', {
      metadata: { tmdbId: '949', imdbId: 'tt0113277', title: 'Heat', originalTitle: 'Heat', year: '1995', releaseDate: '1995-12-15', directors: ['Michael Mann'], coverUrl: null, source: 'tmdb' },
      matchScore: 1,
    })
  })
  const before = filesIn(root)

  let app = await launch(f)
  await app.click('Scan library', library('Films'))
  await app.click('Approve', card('Heat'))
  const promised = await app.run(`[...document.querySelectorAll('.item-file-to')].map(e => e.textContent)`)
  await app.click('Fix 1 item')
  await app.click(/^Move 1 /, dialog)
  await app.see(/Done\s*1\s*moved/)
  assert.deepEqual(filesIn(root), {
    'Heat (1995)/Heat (1995).mkv': 'Heat.1995.1080p.mkv',
    'Heat (1995)/Heat (1995).en.srt': 'Heat.1995.1080p.en.srt',
  })
  assert.deepEqual(promised.sort(), fs.readdirSync(path.join(root, 'Heat (1995)')).sort(), 'the card named every file as it ended up')
  await app.close()

  app = await launch(f)
  await app.click('Library settings', library('Films'))
  await app.click('Move history')
  await app.click(/^Undo \d+ moves?$/)
  await app.click(/^Confirm revert of /)
  await app.see(/Reverted (\d+) of \1 moves/)
  assert.deepEqual(filesIn(root), before)
  await app.close()
})

test('an edit that makes an item a copy of another says so at once', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Audio', ['Books/One [B000000001]/a.m4b', 'Books/Two [B000000002]/a.m4b'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' })
    for (const [asin, title] of [['B000000001', 'One'], ['B000000002', 'Two']]) cache('audnexus').setById(asin, { metadata: book(asin, title) })
  })
  const app = await launch(f)
  await app.click('Scan library', library('Audio'))
  await app.see(/Approve all matching \(2\)/)
  await app.click(/^Edit/, card('Two'))
  await app.until(`(() => {
    const label = [...document.querySelectorAll('[role=dialog] label')].find(l => /ASIN/.test(l.textContent))
    if (!label) return false
    const input = label.querySelector('input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'B000000001')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`, 'the ASIN box')
  await app.click('Apply', dialog)
  await app.see(/2 copies of this item/)
  await app.see(/Approve all matching \(1\)/)
  await app.close()
})

test('an edit changes the one thing that was typed, and clears what was cleared', LIMIT, async t => {
  const f = fixture(t)
  const cut = "Heat (1995) {edition-Director's Cut}"
  const root = f.library('Films', [`${cut}/film.mkv`])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'movies', rootPath: root, name: 'Films', options: { tmdbApiKey: 'not-a-key' } })
    cache('tmdb').setBySearch('heat', '1995', {
      metadata: { tmdbId: '949', imdbId: 'tt0113277', title: 'Heat', originalTitle: 'Heat', year: '1995', releaseDate: '1995-12-15', directors: ['Michael Mann'], coverUrl: null, source: 'tmdb' },
      matchScore: 1,
    })
  })
  const app = await launch(f)
  const shows = name => app.until(`document.querySelector('.drawer-path.to')?.textContent.endsWith(${JSON.stringify(`${path.sep}${name}`)})`, `${name} as the destination`)
  const apply = async () => {
    await app.click('Apply', dialog)
    await app.until(`!document.querySelector('[role=dialog]')`, 'the drawer closed')
  }
  await app.click('Scan library', library('Films'))
  await app.see(/1 films?|1 movies?/i)
  await app.click(/^All/)

  await app.click(/^Edit/, card('Heat'))
  await shows(cut)
  assert.equal(await app.run(`[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent === 'Apply').disabled`), true, 'nothing to apply yet')
  await type(app, 'Year', '1996')
  await shows("Heat (1996) {edition-Director's Cut}")
  await type(app, 'Year', '1995')
  await shows(cut)
  await type(app, 'Year', '1996')
  await shows("Heat (1996) {edition-Director's Cut}")
  await apply()
  await app.see(/Heat \(1996\) \{edition-Director's Cut\}/)

  await app.click(/^Edit/, card('Heat'))
  await type(app, 'Edition', '')
  await shows('Heat (1996)')
  await apply()
  await app.click('Approve', card('Heat'))
  await app.click('Fix 1 item')
  await app.click(/^Move 1 /, dialog)
  await app.see(/Done\s*1\s*moved/)
  assert.deepEqual(filesIn(root), { 'Heat (1996)/film.mkv': `${cut}/film.mkv` })
  await app.close()
})

test('a search in the drawer starts from the show, and not from its episode', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Shows', ['Made Up/Season 01/Made Up - S01E02 - Part 2.mkv'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'tv', rootPath: root, name: 'Shows', options: { tmdbApiKey: 'not-a-key' } })
    cache('tmdb-tv').setBySearch('Made Up', null, { metadata: { showId: '1', showName: 'Made Up', showYear: '2020', coverUrl: null, seasons: [] }, matchScore: 1 })
    cache('tmdb-tv').setById('1:s1', { metadata: { episodes: [{ episode: 2, title: 'Part 2', airDate: null }] } })
  })
  const app = await launch(f)
  await app.click('Scan library', library('Shows'))
  await app.click(/^All/)
  await app.click(/^Edit/, card('Part 2'))
  await app.until(`document.querySelector('[role=dialog] input')?.placeholder.includes('(default: "Made Up")')`, 'the show as what is searched for')
  await app.close()
})

test('an edit that takes an approval back from another card says so on that card at once', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Shows', ['Dusk/S01E01.mkv', 'Lantern/S01E01.mkv'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'tv', rootPath: root, name: 'Shows', options: { tmdbApiKey: 'not-a-key' } })
    for (const [showId, showName] of [['1', 'Dusk'], ['2', 'Lantern']]) {
      cache('tmdb-tv').setBySearch(showName, null, { metadata: { showId, showName, showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 1 }] }, matchScore: 1 })
      cache('tmdb-tv').setById(`${showId}:s1`, { metadata: { episodes: [{ episode: 1, title: `Tale of ${showName}`, airDate: null }] } })
    }
  })
  const app = await launch(f)
  await app.click('Scan library', library('Shows'))
  await app.click('Approve', card('Tale of Lantern'))
  await app.see(/Approve all matching \(1\)/)
  await app.click(/^Edit/, card('Tale of Dusk'))
  await type(app, 'Show', 'Lantern')
  await app.click('Apply', dialog)
  await app.until(`[...document.querySelectorAll('.item-card')].some(c => c.textContent.includes('Tale of Lantern') &&
    c.textContent.includes('no longer approved') && [...c.querySelectorAll('button')].some(b => b.textContent.trim() === 'Approve'))`, 'the other card, not approved')
  await app.close()
})

test('an episode where it belongs reads as correct, with what is remarked of it beside it', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Shows', ['Made Up/Season 00/Made Up - S00E01 - Part 1.mkv'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'tv', rootPath: root, name: 'Shows', options: { tmdbApiKey: 'not-a-key' } })
    cache('tmdb-tv').setBySearch('Made Up', null, { metadata: { showId: '1', showName: 'Made Up', showYear: '2020', coverUrl: null, seasons: [] }, matchScore: 1 })
    cache('tmdb-tv').setById('1:s0', { metadata: { episodes: [{ episode: 1, title: 'Part 1', airDate: null }] } })
  })
  const app = await launch(f)
  await app.click('Scan library', library('Shows'))
  await app.click(/^All/)
  await app.until(`document.querySelector('.item-card.clean .clean-badge')`, 'the card as correct')
  assert.equal(await app.run(`document.querySelector('.item-card .badges').textContent`), 'Special')
  assert.equal(await app.run(`document.body.textContent.includes('No fix found')`), false)
  assert.equal(await app.run(`document.querySelector('.library-sub-stats').textContent.includes('Nothing needs attention')`), true)
  await app.close()
})

// --- quitting -------------------------------------------------------------

const COUNT = 12
const [FINISH, STOP, STAY] = [0, 1, 2]

// Starts moving twelve books, with the app asked to quit as given ones move.
async function moving(t, quitAt, choices) {
  const f = fixture(t)
  const books = Array.from({ length: COUNT }, (_, i) => ({ asin: `B1000000${String(i).padStart(2, '0')}`, title: `Book ${'ABCDEFGHIJKL'[i]}` }))
  const root = f.library('Audio', books.map(b => `Books/${b.title} [${b.asin}]/a.m4b`))
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' })
    for (const b of books) cache('audnexus').setById(b.asin, { metadata: book(b.asin, b.title) })
  })
  const app = await launch(f, { quitAt })
  for (const response of choices) await app.answer('showMessageBox', { response })
  await app.click('Scan library', library('Audio'))
  await app.click(`Approve all matching (${COUNT})`)
  await app.click(`Fix ${COUNT} items`)
  await app.click(`Move ${COUNT} folders`, dialog)
  await app.ends()

  const files = filesIn(root)
  assert.deepEqual(Object.values(files).sort(), books.map(b => `Books/${b.title} [${b.asin}]/a.m4b`).sort(), 'every book is somewhere, once')
  const count = status => readLog(root).filter(e => e.status === status).length
  const moved = Object.keys(files).filter(p => p.startsWith('Ann Author/')).length
  return { f, app, count, moved }
}

test('quitting during a move asks first, and can finish it', LIMIT, async t => {
  const { app, count, moved } = await moving(t, [2], [FINISH])
  assert.equal(app.dialogs.length, 1)
  assert.match(app.dialogs[0].message, /still moving files in “Audio”/)
  assert.equal(app.dialogs[0].buttons[FINISH], 'Finish, then quit')
  assert.equal(moved, COUNT)
  assert.equal(count('moved'), COUNT)
})

test('a quit can be refused, and a later one stops the move with nothing half done', LIMIT, async t => {
  const { f, app, count, moved } = await moving(t, [2, 6], [STAY, STOP])
  assert.equal(app.dialogs.length, 2)
  assert.equal(app.dialogs[0].buttons[STAY], "Don't quit")
  assert.equal(app.dialogs[1].buttons[STOP], 'Stop and quit')
  assert.ok(moved >= 6 && moved < COUNT, `${moved} were moved`)
  assert.deepEqual([count('moved'), count('skipped'), count('planned')], [moved, COUNT - moved, 0])

  const again = await launch(f)
  await again.click('Open library →', library('Audio'))
  const seen = await again.see(/(\d+) approved/)
  assert.equal(Number(seen[1]), COUNT - moved, 'what was not reached is still approved')
  assert.doesNotMatch(await again.run('document.body.textContent'), /cut short/)
  await again.close()
})

test('a book matched to another edition keeps its ASIN, and one from before is not moved', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Audio', ['Books/One [B000000001]/a.m4b'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' })
    cache('audnexus').setById('B000000001', { metadata: null, notFound: true, reason: 'not_found' })
    cache('audnexus').setBySearch('one', 'books', { metadata: book('B000000002', 'One'), matchScore: 0.95 })
  })
  const before = filesIn(root)
  let app = await launch(f)
  await app.click('Scan library', library('Audio'))
  await app.see(/Matched to a different edition \(B000000002\)/)
  await app.click(/^Edit/, card('One'))
  await app.see(/Matched record: B000000002/)
  await type(app, 'ASIN', 'B000000002')
  await app.until(`!/Matched record/.test(document.body.innerText)`, 'the note gone where the two agree')
  await type(app, 'ASIN', 'B000000001')
  await app.click('Cancel', dialog)
  await app.close()

  // As an earlier version stored it, and ticked.
  f.prepare(({ db }) => db.prepare(`UPDATE item SET approved = 1, metadata = json_remove(metadata, '$.folderAsin'),
    proposed_rel_path = ?`).run(path.join('Ann Author', 'One [B000000002]')))
  app = await launch(f)
  await app.click(/^Open library/, library('Audio'))
  await app.click('Fix 1 item')
  await app.click('Move 1 folder', dialog)
  await app.see(/1\s*failed/)
  await app.see(/re-scan before moving this/)
  assert.deepEqual(filesIn(root), before)
  await app.close()
})

test('what a scan could not ask about is said when the library is opened, until one has asked', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Audio', ['Books/One [B000000001]/a.m4b', 'Books/Two [B000000002]/a.m4b'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' })
    cache('audnexus').setById('B000000001', { metadata: book('B000000001', 'One') })
    cache('audnexus').setById('B000000002', { metadata: book('B000000002', 'Two') })
  })
  const quiet = app => app.until(`!/could not be looked up/.test(document.body.innerText)`, 'no word of lookups that failed')
  let app = await launch(f)
  await app.click('Scan library', library('Audio'))
  await app.see(/Approve all matching \(2\)/)
  await quiet(app)
  await app.close()

  // As a scan with nobody to ask leaves it: there is no network here to fail.
  f.prepare(({ db }) => db.prepare("UPDATE item SET extra = json_set(extra, '$.lookupLeft', 'failed') WHERE name LIKE 'One%'").run())
  app = await launch(f)
  await app.click(/^Open library/, library('Audio'))
  await app.see(/1 book could not be looked up and keeps its earlier match\. Scanning again asks about the rest\./)
  await app.click('Scan again')
  await quiet(app)
  await app.see(/Approve all matching \(2\)/)
  await app.close()
})
