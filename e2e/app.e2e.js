// The app itself, from its first window to its last: scan, approve, move and
// undo, on temp libraries. What one module does is for test/; this is for what
// only shows once they are joined up. Run with `npm run e2e`.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { launch } = require('./driver')
const { fixture, filesIn, book } = require('./fixtures')
const { readLog } = require('../src/main/executor')
const { connect } = require('../test/support/mcp')
const { id3 } = require('../test/support/scanned')
const suggestionsRepo = require('../src/main/db/repo/suggestions')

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

test('system files are listed first, and go only once that is confirmed', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Audio', ['Ann/One/a.m4b', 'Ann/One/cover.jpg', 'Ann/One/.DS_Store', 'Ann/Thumbs.db'])
  f.prepare(({ addLibrary }) => { addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' }) })
  const before = filesIn(root)
  const app = await launch(f)
  await app.click('Library settings', library('Audio'))
  await app.click('Clean up system files')
  await app.click('Delete 2 files')
  await app.see(/Confirm: delete 2 files/)
  assert.deepEqual(filesIn(root), before, 'the first click only asks')
  await app.click('Confirm: delete 2 files')
  await app.see(/Deleted 2 files/)
  await app.see(/Nothing to clean up/)
  assert.deepEqual(Object.keys(filesIn(root)).sort(), ['Ann/One/a.m4b', 'Ann/One/cover.jpg'])
  await app.close()
})

test('the album art report is started, read and changes nothing', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Music', ['Ann/Record/01 - One.mp3', 'Ann/Record/back.jpg'])
  f.prepare(({ addLibrary }) => { addLibrary({ mediaType: 'music', rootPath: root, name: 'Music' }) })
  const before = filesIn(root)
  const app = await launch(f)
  await app.click('Library settings', library('Music'))
  await app.click('Album art report')
  await app.click('Start report')
  await app.see(/1 album · Today/)
  await app.see(/Ann.Record/)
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
  const root = f.library('Shows', ['Made Up (2020)/Season 00/Made Up - S00E01 - Part 1.mkv'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'tv', rootPath: root, name: 'Shows', options: { tmdbApiKey: 'not-a-key' } })
    cache('tmdb-tv').setBySearch('Made Up (2020)', null, { metadata: { showId: '1', showName: 'Made Up', showYear: '2020', coverUrl: null, seasons: [] }, matchScore: 1 })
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
  // What was not reached is still approved. It says none until the counts have come.
  await again.see(new RegExp(`\\b${COUNT - moved} approved`))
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

// --- agents -----------------------------------------------------------------

// Works the switch, which is not a button.
const turn = (app, on) => app.until(`(() => {
  const box = document.querySelector('[role=dialog] input[type=checkbox]')
  if (!box || box.disabled) return false
  if (box.checked !== ${on}) box.click()
  return true
})()`, 'the switch')

// Turns agents on, and answers what the dialog gives to set one up with: a command,
// or on Windows, where there is none for a packaged app, the JSON.
async function letAgentsIn(app) {
  await app.click('Agent access…')
  await turn(app, true)
  await app.see(/No agent is connected\./)
  const command = await app.run(`document.querySelector('.agent-command').textContent`)
  await app.click('Close', dialog)
  return command
}

// An agent, started with that as it stands: a command by the system's own shell.
async function agentBy(f, setup, name = undefined) {
  const stdio = ['pipe', 'pipe', 'pipe']
  const { command, args, env } = setup.startsWith('{') ? JSON.parse(setup).mcpServers['snail-wrangler'] : {}
  const child = command ? spawn(command, args, { env: { ...process.env, ...env }, stdio }) : spawn(setup, { shell: true, stdio })
  let said = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { said += chunk })
  child.stdin.on('error', () => {})
  const ended = new Promise(resolve => child.on('close', code => resolve({ code, said })))
  // One whose app has gone goes by itself.
  f.atEnd(() => { child.stdin.end() })
  const client = connect({ send: child.stdin, receive: child.stdout, name })
  const opened = await Promise.race([client.open(), ended.then(({ said }) => { throw new Error(`the launcher ended: ${said}`) })])
  // Scans, and waits until it is over.
  const scan = async args => {
    // There is a pause between one folder and the next.
    for (;;) {
      const { isError, content } = await client.call('start_scan', args)
      if (!isError) break
      if (!/only just scanned/.test(content[0].text)) throw new Error(content[0].text)
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    for (;;) {
      const { phase } = await client.ask('scan_progress', { library_id: args.library_id })
      if (['done', 'failed', 'stopped'].includes(phase)) return phase
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  return { ...client, opened, ended, scan }
}

// Two books to be moved, a film, and what is known of them.
function shelves(t) {
  const f = fixture(t)
  const root = f.library('Audio', ['Books/One [B000000001]/a.m4b', 'Books/Two [B000000002]/a.m4b'])
  const films = f.library('Films', ['Heat.1995.1080p/film.mkv'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'movies', rootPath: films, name: 'Films', options: { tmdbApiKey: 'not-a-key' } })
    addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' })
    for (const [asin, title] of [['B000000001', 'One'], ['B000000002', 'Two'], ['B000000003', 'Three'], ['B000000004', 'Four']]) cache('audnexus').setById(asin, { metadata: book(asin, title) })
  })
  return { f, root }
}
// What the walk of a scan finds, and the last one did not.
const putThree = root => {
  fs.mkdirSync(path.join(root, 'Books', 'Three [B000000003]'))
  fs.writeFileSync(path.join(root, 'Books', 'Three [B000000003]', 'a.m4b'), 'three')
}

test('agents are let in from the window, look and scan while it is on, and move nothing', LIMIT, async t => {
  const { f, root } = shelves(t)
  const endpoint = path.join(f.dir, 'profile', 'user-data', 'agent-access.json')
  let app = await launch(f)

  await app.run(`document.querySelector('.topbar-btn').focus()`)
  await app.click('Agent access…')
  await app.see(/Agents you connect can read your audiobook and music libraries: file names, folder paths, what they were matched to and what you decided about them\. If an agent uses a cloud model, those are sent to it\. Agents can start scans and look titles up online\. They cannot move files or approve anything\. They can leave suggestions beside your items\. A suggestion changes nothing until you accept it, but an item an agent says is matched wrongly is left out when you approve many at once\. A scan that an agent has started carries on after this is turned off\. You can cancel it in the library\. Suggestions stay too, until you decide about them\. Film and television libraries are not shown to them, because TMDB's terms do not allow its data to be used with AI\./)
  assert.equal(await app.run(`document.querySelector('[role=dialog] input').checked`), false, 'it is off')
  await app.until(`document.activeElement === document.querySelector('[role=dialog] input')`, 'the focus on the switch')
  assert.equal(await app.run(`!!document.querySelector('.agent-command')`), false)
  assert.ok(!fs.existsSync(endpoint))
  await app.run(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
  await app.until(`!document.querySelector('[role=dialog]')`, 'Escape closing it')
  assert.equal(await app.run(`document.activeElement.textContent`), 'Agent access…', 'and the focus back where it was')

  const command = await letAgentsIn(app)
  assert.ok(fs.existsSync(endpoint))
  // It is the app that is started, since a packaged one has no node to offer.
  assert.match(command, process.platform === 'win32' ? /"ELECTRON_RUN_AS_NODE": "1"/ : /^env ELECTRON_RUN_AS_NODE=1 /)
  const before = filesIn(root)
  const agent = await agentBy(f, command)
  const { libraries } = await agent.ask('list_libraries')
  assert.deepEqual(libraries.map(l => [l.name, l.state]), [['Audio', 'never_scanned']])
  await app.click('Agent access…')
  await app.see(/1 agent is connected\./)
  if (process.platform !== 'win32') {
    await app.click('Copy command', dialog)
    await app.see(/Copied\./)
    assert.equal(await app.copied(), command)
  }
  await app.click('Copy as JSON', dialog)
  await app.see(/It goes in the agent's MCP settings file/)
  const { command: program, args } = JSON.parse(await app.copied()).mcpServers['snail-wrangler']
  if (process.platform !== 'win32') assert.ok([program, ...args].every(part => command.includes(part.replace(/'/g, `'\\''`))))
  await app.click('Close', dialog)

  // Its scan shows on the card, and then under the screen that is open.
  assert.equal(await agent.scan({ library_id: libraries[0].id }), 'done')
  await app.click('Open library →', library('Audio'))
  await app.see(/2 books/)
  putThree(root)
  assert.equal(await agent.scan({ library_id: libraries[0].id, folder: 'Books' }), 'done')
  await app.see(/This library was scanned again, and this is the new list\./)
  await app.see(/3 books/)
  await app.click('Approve', card('Three'))
  await app.see(/1 approved/)
  assert.deepEqual(filesIn(root), { ...before, 'Books/Three [B000000003]/a.m4b': 'three' })
  assert.ok(!fs.existsSync(path.join(root, 'moves.log')))

  // Off.
  await app.click('Back to all libraries')
  await app.click('Agent access…')
  await turn(app, false)
  await app.until(`!document.querySelector('.agent-command')`, 'nothing to set up')
  const { code, said } = await agent.ended
  assert.equal(code, 1)
  assert.match(said, /agent access was turned off/)
  assert.ok(!fs.existsSync(endpoint))
  await assert.rejects(agentBy(f, command), /agent access is turned off in it/)

  // On, and it is on the next time, and off after that if it was left so.
  await turn(app, true)
  await app.see(/No agent is connected\./)
  await app.close()
  assert.ok(!fs.existsSync(endpoint), 'nothing is left once it has quit')
  app = await launch(f)
  const again = await agentBy(f, command)
  assert.equal((await again.ask('list_libraries')).libraries[0].items, 3)
  await app.click('Agent access…')
  await app.see(/1 agent is connected\./)
  await turn(app, false)
  await again.ended
  await app.close()
  app = await launch(f)
  await app.see(/Your libraries/)
  assert.ok(!fs.existsSync(endpoint))
  await app.close()
})

test('a scan by an agent stops a move that is about to be confirmed, and leaves an edit where it is', LIMIT, async t => {
  const { f, root } = shelves(t)
  const app = await launch(f)
  const agent = await agentBy(f, await letAgentsIn(app))
  const [{ id }] = (await agent.ask('list_libraries')).libraries
  await agent.scan({ library_id: id })
  await app.click('Open library →', library('Audio'))
  await app.click('Approve', card('One'))
  await app.click('Fix 1 item')
  await app.see(/Move 1 folder\?/)
  putThree(root)
  const before = filesIn(root)

  await agent.scan({ library_id: id, folder: 'Books' })
  await app.until(`!document.querySelector('[role=dialog]')`, 'the question gone')
  await app.see(/This library was scanned again, so nothing was moved\. Look over the new list, then press Fix again\./)
  assert.deepEqual(filesIn(root), before)
  await app.see(/1 approved/)

  await app.click(/^Edit/, card('Two'))
  await type(app, 'Title', 'Typed by hand')
  await agent.scan({ library_id: id, folder: 'Books' })
  await app.see(/This library has been scanned again since you opened this, so it can no longer be applied\./)
  assert.ok(await app.run(`[...document.querySelectorAll('[role=dialog] input')].some(i => i.value === 'Typed by hand')`), 'what was typed is still there')
  assert.equal(await app.run(`[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent === 'Apply').disabled`), true)
  await app.run(`window.confirm = () => true; null`)
  await app.click('Cancel', dialog)
  await app.click(/^Edit/, card('Two'))
  await type(app, 'Title', 'Typed by hand')
  await app.click('Apply', dialog)
  await app.see(/Typed by hand/)

  await app.click('Fix 1 item')
  await app.click('Move 1 folder', dialog)
  await app.see(/Done\s*1\s*moved/)
  assert.ok('Ann Author/One [B000000001]/a.m4b' in filesIn(root))

  // One that is asked for while the outcome is on show is there on the way back.
  await agent.scan({ library_id: id, folder: 'Books' })
  await app.click(/^Back to library/)
  await app.click('Approve', card('Three'))
  await app.see(/1 approved/)
  await app.close()
})

test('an app that was killed is no reason for agents not to get in the next time', LIMIT, async t => {
  const { f } = shelves(t)
  let app = await launch(f)
  await letAgentsIn(app)
  await app.kill()
  app = await launch(f)
  await app.click('Agent access…')
  await app.see(/No agent is connected\./)
  const agent = await agentBy(f, await app.run(`document.querySelector('.agent-command').textContent`))
  assert.equal((await agent.ask('list_libraries')).total, 1)
  await app.close()
})

// --- a scan that somebody else asked for ----------------------------------------

// Scans one folder without this window having asked, as an agent does, and at once.
const scanBehind = (app, root) =>
  app.run(`window.electron.getActiveLibrary().then(({ id }) => { window.electron.scanFolder(id, ${JSON.stringify(path.join(root, 'Books'))}); return null })`)

// The review screen of a library with two books in it, the first approved.
async function reviewing(t) {
  const { f, root } = shelves(t)
  const app = await launch(f)
  await app.click('Scan library', library('Audio'))
  await app.click('Approve', card('One'))
  await app.see(/1 approved/)
  return { app, root }
}
const button = (label, where = 'document') => `[...${where}.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`
const inDialog = `document.querySelector('[role=dialog]')`

test('while a library is walked again nothing can be moved, and typing stays where it is', LIMIT, async t => {
  const { app, root } = await reviewing(t)
  await app.click('Fix 1 item')
  await app.see(/Move 1 folder\?/)
  assert.equal(await app.run(`${button('Move 1 folder', inDialog)}.disabled`), false)
  await app.run(`${button('Move 1 folder', inDialog)}.focus()`)
  await app.holdWalks(true)
  await scanBehind(app, root)
  await app.see(/Nothing can be moved until that is over, and if it finds a new list you will be asked to look that over first\./)
  assert.equal(await app.run(`${button('Move 1 folder', inDialog)}.disabled`), true)
  await app.until(`document.activeElement === ${button('Cancel', inDialog)}`, 'the focus on Cancel')
  await app.click('Cancel', dialog)
  await app.see(/This library is being scanned again\. Walking Books… You can go on meanwhile: what you decide here is carried over\./)
  assert.equal(await app.run(`${button('Fix 1 item')}.disabled`), true)
  await app.click('Approve', card('Two'))
  await app.see(/2 approved/)

  // Stopped, and everything is as it was.
  await app.click('Cancel scan')
  await app.see(/Stopping…/)
  await app.holdWalks(false)
  await app.until(`!document.body.innerText.includes('being scanned again')`, 'the end of it')
  assert.equal(await app.run(`${button('Fix 2 items')}.disabled`), false)

  // One that begins while something is being typed.
  await app.click(/^Edit/, card('Two'))
  const title = `[...document.querySelectorAll('[role=dialog] label')].find(l => l.firstChild.textContent === 'Title').querySelector('input')`
  await app.until(`document.activeElement?.closest('[role=dialog]') != null`, 'the focus in the drawer')
  await app.run(`${title}.focus()`)
  await app.holdWalks(true)
  await scanBehind(app, root)
  await app.see(/being scanned again/)
  assert.equal(await app.run(`document.activeElement === ${title}`), true, 'the box that was being typed in has the focus still')
  await app.holdWalks(false)
  await app.see(/this is the new list/)
  assert.equal(await app.run(`document.activeElement === ${title}`), true)
  await app.click('Cancel', dialog)

  // What was said of that one is gone with the next.
  await app.holdWalks(true)
  await scanBehind(app, root)
  await app.see(/being scanned again/)
  await app.until(`!document.body.innerText.includes('this is the new list')`, 'the notice gone')
  await app.holdWalks(false)
  await app.see(/this is the new list/)
  await app.close()
})

test('a window that has not heard of a new scan goes on to it once it is refused', LIMIT, async t => {
  const { app, root } = await reviewing(t)
  const silent = async on => { for (const channel of ['scan:progress', 'scan:settled']) await app.mute(channel, on) }
  const isStored = before => app.until(`window.electron.getActiveLibrary().then(({ id }) => window.electron.getScan(id)).then(scan => scan.total === ${before})`, 'the new scan')
  await silent(true)
  putThree(root)
  await scanBehind(app, root)
  await isStored(3)
  await app.see(/2 books/)
  await app.click('Approve', card('Two'))
  await app.see(/Nothing was changed\. "Audio" has been scanned again since this list was made/)
  await app.see(/3 books/)
  await app.see(/1 approved/)

  // And a move.
  await app.click('Fix 1 item')
  await app.see(/Move 1 folder\?/)
  fs.mkdirSync(path.join(root, 'Books', 'Four [B000000004]'))
  fs.writeFileSync(path.join(root, 'Books', 'Four [B000000004]', 'a.m4b'), 'four')
  const before = filesIn(root)
  await scanBehind(app, root)
  await isStored(4)
  await app.click('Move 1 folder', dialog)
  await app.see(/Nothing was moved\. "Audio" has been scanned again/)
  await app.see(/4 books/)
  assert.deepEqual(filesIn(root), before)
  await silent(false)
  await app.click('Fix 1 item')
  await app.click('Move 1 folder', dialog)
  await app.see(/Done\s*1\s*moved/)
  await app.close()
})

const again = { selector: '.notice', text: 'was scanned again' }

test('answers about the last scan that come late are not taken for the new one', LIMIT, async t => {
  const { app, root } = await reviewing(t)
  // A page of the old scan, answered after the new one's.
  await app.holdAnswers('items:page')
  await app.run(`(() => {
    const box = document.querySelector('.library-search')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, 'e')
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await app.answersHeld('items:page', 1)
  putThree(root)
  await scanBehind(app, root)
  await app.answersHeld('items:page', 2)
  await app.letAnswerGo('items:page', 1)
  await app.see(/Three \[B000000003\]/)
  await app.letAnswerGo('items:page', 0)
  await new Promise(resolve => setTimeout(resolve, 300))
  await app.see(/Three \[B000000003\]/)
  assert.equal(await app.run(`document.querySelectorAll('.item-card').length`), 2)
  await app.letAnswerGo('items:page')

  // What was approved in the old one, on its way when the new one came.
  await app.holdAnswers('items:approved')
  await app.click('Fix 1 item')
  await app.answersHeld('items:approved', 1)
  await app.click('Dismiss', again)
  await scanBehind(app, root)
  await app.see(/this is the new list/)
  await app.letAnswerGo('items:approved')
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(await app.run(`!!${inDialog}`), false)
  await app.click('Dismiss', again)
  await scanBehind(app, root)
  await app.see(/This library was scanned again/)
  await app.see(/this is the new list/)
  await app.close()
})

test('the list is where it was once its scan has been replaced', LIMIT, async t => {
  const f = fixture(t)
  const asins = Array.from({ length: 90 }, (_, n) => `B0000001${String(n).padStart(2, '0')}`)
  const root = f.library('Audio', asins.map((asin, n) => `Books/Title ${String(n).padStart(2, '0')} [${asin}]/a.m4b`))
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' })
    asins.forEach((asin, n) => cache('audnexus').setById(asin, { metadata: book(asin, `Title ${String(n).padStart(2, '0')}`) }))
  })
  const app = await launch(f)
  await app.click('Scan library', library('Audio'))
  await app.see(/90 need attention/)
  await app.until(`(() => {
    const more = [...document.querySelectorAll('.list-more button')][0]
    more?.click()
    return document.querySelectorAll('.item-card').length === 90
  })()`, 'all of them')
  const list = `document.querySelector('.item-list')`
  await app.run(`${list}.scrollTop = 9000`)
  const at = `(() => {
    const top = ${list}.getBoundingClientRect().top
    return [...document.querySelectorAll('.item-card')].findIndex(c => c.getBoundingClientRect().bottom > top)
  })()`
  const was = await app.run(at)
  assert.ok(was > 30, `${was}`)
  await new Promise(resolve => setTimeout(resolve, 100))
  await scanBehind(app, root)
  await app.see(/this is the new list/)
  await app.until(`document.querySelectorAll('.item-card').length === 90 && !document.querySelector('.item-card.pending')`, 'all of the new ones')
  // And stays so when the last of them has been looked up and the list is read again.
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(await app.run(`document.querySelectorAll('.item-card').length`), 90)
  // The notice above the list takes a little of its height.
  await app.until(`Math.abs(${at} - ${was}) <= 1`, `being at ${was} again`)

  // Nor is a list that was opened at its end read again from its start.
  await app.click('Dismiss', again)
  await app.run(`${list}.scrollTop = 0`)
  await app.click(/^All\s*90$/)
  await app.until(`document.querySelectorAll('.item-card').length === 60`, 'the first page')
  await app.run(`document.activeElement.blur(); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'G' })); null`)
  const first = `document.querySelector('.item-card').textContent.slice(0, 40)`
  await app.until(`${first}.includes('Title 30')`, 'the last page')
  // With lookups that go on for a while, which end with the list being read again.
  await app.mute('metadata:done', true)
  await scanBehind(app, root)
  await app.see(/this is the new list/)
  await app.until(`${first}.includes('Title 30')`, 'the last page of the new scan')
  await app.mute('metadata:done', false)
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.match(await app.run(first), /Title 30/)
  await app.close()
})

test('scrolling on for more leaves the list where it is, and the keys still go to the cursor', LIMIT, async t => {
  const f = fixture(t)
  const asins = Array.from({ length: 90 }, (_, n) => `B0000001${String(n).padStart(2, '0')}`)
  const root = f.library('Audio', asins.map((asin, n) => `Books/Title ${String(n).padStart(2, '0')} [${asin}]/a.m4b`))
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' })
    asins.forEach((asin, n) => cache('audnexus').setById(asin, { metadata: book(asin, `Title ${String(n).padStart(2, '0')}`) }))
  })
  const app = await launch(f)
  await app.click('Scan library', library('Audio'))
  await app.see(/90 need attention/)
  await app.until(`document.querySelectorAll('.item-card').length === 60 && !document.querySelector('.item-card.pending')`, 'the first page')
  const list = `document.querySelector('.item-list')`
  const inView = title => `(() => {
    const [l, c] = [${list}, document.querySelector('.item-card.focused')].map(e => e?.getBoundingClientRect())
    return !!c && document.querySelector('.item-card.focused').textContent.includes('${title} [') && c.top >= l.top - 1 && c.bottom <= l.bottom + 1
  })()`
  await app.run(`document.activeElement.blur(); null`)
  await app.key('j')
  await app.until(inView('Title 00'), 'the cursor on the first')

  // As a wheel has it: the cursor stays behind.
  const at = await app.run(`${list}.scrollTop = ${list}.scrollHeight - ${list}.clientHeight - 200; ${list}.scrollTop`)
  assert.ok(at > 3000, `${at}`)
  await app.until(`document.querySelectorAll('.item-card').length === 90`, 'the rest of them')
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(await app.run(`${list}.scrollTop`), at)

  await app.key('j')
  await app.until(inView('Title 01'), 'the cursor on the second')
  await app.run(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'G' })); null`)
  await app.until(inView('Title 89'), 'the cursor on the last')
  await app.key('g')
  await app.until(inView('Title 00'), 'the cursor on the first again')

  // At an end the cursor has nowhere to go, but is brought back all the same.
  await app.run(`${list}.scrollTop = 3000; null`)
  await app.until(`!${inView('Title 00')}`, 'the cursor out of sight')
  await app.key('k')
  await app.until(inView('Title 00'), 'the cursor back in sight')
  await app.close()
})

// --- what an agent suggests -------------------------------------------------------

const COVER = colour => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60" fill="${colour}"/></svg>`)}`
const NUMBERS = ['One', 'Two', 'Three', 'Four', 'Five', 'Six']
const asinOf = title => `B00000000${NUMBERS.indexOf(title) + 1}`

// The review screen of a library that an agent has scanned, and the agent. `rel` is where
// the book of a title is, and `suggest` leaves something with it.
async function suggesting(t, { files = NUMBERS.slice(0, 4).map(title => `Books/${title} [${asinOf(title)}]/a.m4b`), name = 'Claude Code' } = {}) {
  const f = fixture(t)
  const root = f.library('Audio', files)
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' })
    for (const title of NUMBERS) cache('audnexus').setById(asinOf(title), { metadata: book(asinOf(title), title, { coverUrl: COVER('teal') }) })
  })
  const app = await launch(f)
  await app.provide('https://api.audnex.us/books/B000000099', {
    asin: 'B000000099', title: 'Other', authors: [{ name: 'Ben Writer' }, { name: 'Cee Other' }], narrators: [{ name: 'Dee Reader' }],
    seriesPrimary: { name: 'Tales', position: '2' }, image: COVER('crimson'),
  })
  const agent = await agentBy(f, await letAgentsIn(app), name)
  const [{ id }] = (await agent.ask('list_libraries')).libraries
  await agent.scan({ library_id: id })
  await app.click('Open library →', library('Audio'))
  await app.see(/Approve all matching/)
  const refOf = async (title, where = '') => {
    const { items } = await agent.ask('find_items', { library_id: id, query: title })
    return items.find(item => item.path.includes(title) && item.path.includes(where)).item
  }
  const suggest = async (title, kind = 'approve', more = {}, where) =>
    agent.ask('suggest', { item: await refOf(title, where), kind, reason: 'It fits.', ...more })
  const withdraw = async (title, kind) => agent.ask('withdraw_suggestion', { item: await refOf(title), kind })
  return { f, app, agent, root, id, suggest, withdraw, refOf }
}
const panel = text => ({ selector: '.agent-panel', text })
const AGENTS = /^Agent suggestions\s*\d+$/
const panelIn = title => `[...document.querySelectorAll('.item-card')].find(c => c.textContent.includes(${JSON.stringify(title)}))?.querySelector('.agent-panel')`
const find = (app, text) => app.run(`(() => {
  const box = document.querySelector('.library-search')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, ${JSON.stringify(text)})
  box.dispatchEvent(new Event('input', { bubbles: true }))
})()`)
// How far from the top of the window something is, once it is drawn.
const topOf = (app, what) => app.run(`new Promise(done => requestAnimationFrame(() => done((${what}).getBoundingClientRect().top)))`)

test('what an agent suggests is on the card, and only what the owner accepts is done', LIMIT, async t => {
  const { app, agent, root, id, suggest } = await suggesting(t)
  const before = filesIn(root)
  assert.equal(await app.run(`document.body.innerText.includes('Agent suggestions')`), false, 'no tab with nothing in it')
  const markup = 'See <b>this</b> <img src=x onerror=alert(1)> **now** at https://example.com [link](https://example.com)'
  await suggest('One', 'approve', { reason: markup })
  await suggest('Two', 'approve', { reason: 'Two is right.' })
  await app.see(/2 suggestions from an agent have come in since this list was read\. Show them/)
  assert.equal(await app.run(`document.querySelectorAll('.agent-panel').length`), 0, 'the list is left alone')
  await app.click('Show them')
  await app.see(/An agent calling itself “Claude Code” suggests approving this move\. Its reason:/)
  assert.equal(await app.run(`${panelIn('One [')}.querySelector('.agent-reason').textContent`), `“${markup}”`)
  assert.equal(await app.run(`${panelIn('One [')}.querySelector('.agent-reason').childElementCount`), 0)
  assert.equal(await app.run(`document.activeElement.className`), 'item-list')

  // Accepted, by the keyboard: the focus goes to what came of it.
  await app.run(`${panelIn('One [')}.querySelector('.agent-accept').focus()`)
  const place = await topOf(app, `${panelIn('Two [')}`)
  await app.click('Approve this move', panel('See <b>'))
  await app.see(/Approved\. Nothing is moved until you press Fix\./)
  assert.equal(await app.run(`document.activeElement.className`), 'agent-note')
  assert.equal(await topOf(app, `${panelIn('Two [')}`), place, 'and nothing has moved up')
  await app.see(/1 approved/)
  assert.deepEqual(filesIn(root), before)

  // The other is dismissed on the tab, which says that there are none left.
  await app.click(AGENTS)
  await app.until(`document.querySelectorAll('.item-card').length === 1`, 'the one on the tab')
  assert.match(await app.run(`[...document.querySelectorAll('.bulk-bar button')].find(b => b.textContent.startsWith('Approve all')).title`), /one at a time/)
  await app.click('Dismiss', panel('Two is right.'))
  await app.see(/Dismissed\. It stays so if an agent suggests the same again\./)
  await app.see(/There are no suggestions left to decide about\. Go to “Needs attention”/)
  await app.click('Go to “Needs attention”')
  await app.until(`![...document.querySelectorAll('.filter-tab')].some(tab => tab.textContent.startsWith('Agent'))`, 'the tab gone')
  assert.equal((await suggest('Two', 'approve')).suggestion.state, 'dismissed')

  await app.click('Fix 1 item')
  await app.click('Move 1 folder', dialog)
  await app.see(/Done\s*1\s*moved/)
  assert.ok('Ann Author/One [B000000001]/a.m4b' in filesIn(root))
  await app.click('Undo 1 move')
  await app.click(/^Click again|^Confirm/)
  await app.see(/Reverted 1 of 1 moves/)
  assert.deepEqual(filesIn(root), before)

  // Scanned again, it stays dismissed.
  await app.click(/^Back to library/)
  await agent.scan({ library_id: id, folder: 'Books' })
  await app.see(/this is the new list/)
  await suggest('Two', 'approve')
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(await app.run(`document.querySelectorAll('.agent-panel').length + document.querySelector('.agent-news').childElementCount`), 0)
  await app.close()
})

test('another match says all that it changes, and is used without the move being approved', LIMIT, async t => {
  const { app, suggest } = await suggesting(t, { name: 'X” suggests nothing. “Approved by owner' })
  await suggest('One', 'rematch', { provider_id: 'B000000099', reason: 'The folder has the wrong ID.' })
  await app.click('Show it')
  await app.see(/An agent calling itself “X' suggests nothing\. 'Approved by owner” suggests other details for this item\. Its reason:/)
  const rows = `[...document.querySelectorAll('.agent-fields tbody tr')].map(row => [...row.children].map(cell => cell.textContent))`
  assert.deepEqual(await app.run(rows), [
    ['Author', 'Ann Author', 'Ben Writer'], ['Title', 'One', 'Other'], ['Series', 'none', 'Tales'], ['Series #', 'none', '2'], ['ASIN', 'B000000001', 'B000000099'], ['Cover', '', ''],
  ])
  assert.equal(await app.run(`document.querySelectorAll('.agent-fields img').length`), 2)
  await app.see(/The rest of that record comes with it, and changes the narrators and co-authors\./)
  assert.ok(await app.run(`document.querySelector('.library-view').scrollHeight <= innerHeight`), 'nothing sticks out of the list')
  await app.see(/It would go somewhere else than is proposed now: now Books \/ One \[B000000001\] new Ben Writer/i)
  await app.see(/This does not approve the move\. You do that afterwards\./)

  // It is not in what is approved together, and that is said beside the button.
  await app.click(/^1 left out, doubted by an agent/)
  await app.until(`document.querySelector('.filter-tab.active').textContent.startsWith('Agent')`, 'the tab with it')
  // `a` is for the item, and never for the match.
  await app.run(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' })); null`)
  await app.until(`document.querySelector('.item-card.focused')`, 'the cursor')
  for (const n of [1, 0]) {
    await app.run(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })); null`)
    await app.see(new RegExp(`${n} approved`))
  }
  assert.ok(await app.run(`!!document.querySelector('.agent-accept')`))

  const place = await topOf(app, `document.querySelector('.agent-panel')`)
  await app.click('Use this match')
  await app.see(/This match is used now\. The move is not approved yet: look at where it would go, then approve it\./)
  await app.see(/0 approved/)
  assert.ok(Math.abs(await topOf(app, `document.querySelector('.agent-panel')`) - place) < 60)
  await app.click('Approve', card('Other'))
  await app.see(/1 approved/)
  await app.close()
})

test('a suggestion about one of several copies is beside what is said of them', LIMIT, async t => {
  const files = ['Books/One [B000000001]/a.m4b', 'Copies/One [B000000001]/a.m4b', 'Books/Two [B000000002]/a.m4b']
  const { app, agent, id } = await suggesting(t, { files })
  const { groups } = await agent.ask('list_duplicates', { library_id: id })
  const spare = groups[0].copies.find(copy => !copy.kept && copy.path !== groups[0].suggested?.path) ?? groups[0].copies[1]
  const wanted = await app.run(`[...document.querySelectorAll('.item-card')].find(c => /Another copy is the one being kept/.test(c.textContent))?.querySelector('.path-segments').textContent`)
  assert.ok(wanted && spare)
  const { items } = await agent.ask('find_items', { library_id: id, query: 'One' })
  const other = items.find(item => item.path.replace(/[\\/]/g, '/') === wanted)
  await agent.ask('suggest', { item: other.item, kind: 'keep_copy', reason: 'This one is whole.' })
  await agent.ask('suggest', { item: other.item, kind: 'rematch', fields: { title: 'One, Whole' }, reason: 'It is another cut.' })
  await app.click('Show them')
  await app.see(/suggests keeping this copy/)
  assert.equal(await app.run(`document.querySelectorAll('.agent-panel').length`), 2)
  await app.click('Keep this copy')
  await app.see(/This is the copy being kept now\./)
  await app.see(/This is the one being kept\./)
  assert.ok(await app.run(`!!document.querySelector('.agent-accept')`), 'the other one is still to be decided about')
  await app.close()
})

test('while an agent goes on, the list stays under the pointer and a click is for what was on show', LIMIT, async t => {
  const { app, suggest, withdraw } = await suggesting(t, { files: NUMBERS.map(title => `Books/${title} [${asinOf(title)}]/a.m4b`) })
  // In the order of the list: Five, Four, One, Six, Three, Two.
  await suggest('One', 'approve', { reason: 'As it was on show.' })
  for (const title of ['Two', 'Three', 'Six']) await suggest(title)
  await app.size(900, 600)
  await app.click(AGENTS)
  await app.until(`document.querySelectorAll('.agent-panel').length === 4`, 'all of them')
  const at = await app.run(`(() => { const r = ${panelIn('One [')}.querySelector('.agent-accept').getBoundingClientRect(); return [r.left + 9, r.top + 9] })()`)
  await app.mouse('mouseMove', at[0], at[1])

  // Above it, in its place, and taken back.
  await suggest('Five'); await suggest('Four')
  await suggest('One', 'approve', { reason: 'Put in its place.' })
  await app.see(/3 suggestions from an agent have come in/)
  await app.see(/An agent has taken this back or put something else in its place, so there is nothing to accept here\./)
  assert.equal(await app.run(`document.querySelectorAll('.item-card').length`), 4)
  assert.equal(await app.run(`document.elementFromPoint(${at[0]}, ${at[1]}).closest('.item-card').textContent.includes('One [')`), true)
  for (const type of ['mouseDown', 'mouseUp']) await app.mouse(type, at[0], at[1])
  await new Promise(resolve => setTimeout(resolve, 300))
  await app.see(/0 approved/)
  await withdraw('Two', 'approve')
  await app.until(`document.querySelectorAll('.agent-accept').length === 2`, 'two to accept')

  // Shown when asked for, with the cursor on the item that it was on.
  await app.run(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' })); null`)
  await app.until(`document.querySelector('.item-card.focused')?.textContent.includes('One [')`, 'the cursor on One')
  const place = await topOf(app, `${panelIn('One [')}`)
  await app.click('Show them')
  await app.until(`document.querySelectorAll('.agent-accept').length === 5`, 'all five')
  assert.ok(Math.abs(await topOf(app, `${panelIn('One [')}`) - place) < 1, 'where it was, with two more above it')
  assert.ok(await app.run(`document.querySelector('.item-card.focused').textContent.includes('Put in its place.')`))

  // One that has come to a pointer that lies still is not clicked. This one is where the
  // pointer was put before it was there.
  await app.size(1280, 860)
  const next = await app.run(`(() => { document.querySelector('.item-list').scrollTop = 0; const r = document.querySelectorAll('.agent-accept')[1].getBoundingClientRect(); return [r.left + 9, r.top + 9] })()`)
  await find(app, 'nothing is called this')
  await app.see(/Nothing matches/)
  await app.mouse('mouseMove', next[0], next[1])
  await find(app, '')
  await app.until(`document.elementFromPoint(${next[0]}, ${next[1]})?.closest('.agent-accept')`, 'the button under the pointer')
  for (const type of ['mouseDown', 'mouseUp']) await app.mouse(type, next[0], next[1])
  await new Promise(resolve => setTimeout(resolve, 700))
  await app.see(/0 approved/)
  for (const type of ['mouseDown', 'mouseUp']) await app.mouse(type, next[0], next[1])
  await app.see(/1 approved/)
  await app.close()
})

test('an agent leaves an open drawer alone, and what it suggested stays when it is shut out', LIMIT, async t => {
  const { app, agent, suggest } = await suggesting(t)
  await app.click(/^Edit/, card('Two ['))
  await type(app, 'Title', 'Typed by hand')
  const title = `[...document.querySelectorAll('[role=dialog] label')].find(l => l.firstChild.textContent === 'Title').querySelector('input')`
  await app.run(`${title}.focus()`)
  await suggest('Two', 'rematch', { fields: { title: 'Zwei' } })
  await app.see(/1 suggestion from an agent has come in/)
  assert.deepEqual(await app.run(`[document.activeElement === ${title}, ${title}.value]`), [true, 'Typed by hand'])
  await app.click('Apply', dialog)
  await app.see(/Typed by hand/)

  await suggest('Three', 'approve', { reason: 'Left behind.' })
  await app.click('Back to all libraries')
  await app.click('Agent access…')
  await turn(app, false)
  await agent.ended
  await app.click('Close', dialog)
  await app.click('Open library →', library('Audio'))
  await app.click(AGENTS)
  await app.see(/Left behind\./)
  await app.click('Approve this move')
  await app.see(/1 approved/)
  await app.close()
})

test('the bulk buttons take what they counted and nothing since, and say what an agent holds out', LIMIT, async t => {
  const { app, suggest, withdraw } = await suggesting(t)
  await suggest('One', 'rematch', { fields: { title: 'Uno' }, reason: 'It is Spanish.' })
  await app.see(/1 left out, doubted by an agent/)
  await app.see(/Approve all matching \(3\)/)
  // The window has not heard yet that one is free again and another is not.
  await app.mute('suggestions:changed', true)
  await withdraw('One', 'rematch')
  await suggest('Two', 'rematch', { fields: { title: 'Dos' }, reason: 'It is Spanish.' })
  await app.click('Approve all matching (3)')
  await app.see(/Approved 2 of the 3 items counted\. The other one has changed since, and was left alone\./)
  await app.see(/2 approved/)
  await app.mute('suggestions:changed', false)
  await app.see(/Approve all matching \(1\)/)

  // All at once, after a question, and none that has come in since it was asked.
  await suggest('One', 'approve')
  await app.click(AGENTS)
  await app.click('Dismiss all…')
  await app.see(/Dismiss 2 suggestions\?/)
  await suggest('Four', 'rematch', { fields: { title: 'Cuatro' }, reason: 'Just now.' })
  await app.run(`document.querySelector('[role=dialog] .primary').click()`)
  await app.see(/Just now\./)
  assert.equal(await app.run(`document.querySelectorAll('.agent-panel').length`), 1)
  await app.click('Dismiss all…')
  await app.click('Dismiss 1 suggestion', dialog)
  await app.see(/There are no suggestions left to decide about\. Go to/)
  await app.close()
})

const buttonIn = (title, label) => `[...document.querySelectorAll('.item-card')].find(c => c.textContent.includes(${JSON.stringify(title)}))?.querySelectorAll('button').values().find(b => b.textContent === ${JSON.stringify(label)})`
const focusOn = (app, what) => app.run(`(${what}).focus(); null`)
const cursorOn = title => `!!document.querySelector('.item-card.focused')?.textContent.includes(${JSON.stringify(title)})`
const still = ms => new Promise(resolve => setTimeout(resolve, ms))

test('nothing an agent does takes the focus from where the owner has it', LIMIT, async t => {
  const { app, suggest, withdraw } = await suggesting(t)
  // A search on the agents' tab that finds nothing.
  await suggest('One')
  await app.click(AGENTS)
  await app.see(/calling itself/)
  await focusOn(app, `document.querySelector('.library-search')`)
  await find(app, 'thr')
  await app.see(/Nothing matches/)
  await suggest('Three')
  await app.see(/Its reason: “It fits\.”/)
  assert.equal(await app.run(`document.activeElement.className`), 'library-search')
  for (const key of ['j', 'a']) await app.key(key)
  await app.until(`document.querySelector('.library-search').value === 'thrja'`, 'the rest of what is typed')
  await app.see(/0 approved/)

  // A button that goes as it is about to be pressed leaves the key to nobody else.
  await find(app, '')
  await app.click(/^All/)
  await app.until(`document.querySelectorAll('.item-card').length === 4`, 'all of them')
  await app.run(`document.activeElement.blur(); null`)
  await app.key('j')
  await app.until(cursorOn('Four ['), 'the cursor on the first')
  await suggest('Two')
  await app.see(/1 suggestion from an agent has come in/)
  await focusOn(app, `document.querySelector('.agent-news button')`)
  await withdraw('Two', 'approve')
  await app.until(`!document.querySelector('.agent-news button')`, 'the bar gone')
  await app.key('Space')
  await app.key('Enter')
  await still(300)
  await app.see(/0 approved/)
  assert.equal(await app.run(`!!document.querySelector('[role=dialog]')`), false)
  await app.see(/calling itself/)
  await focusOn(app, buttonIn('One [', 'Dismiss'))
  await withdraw('One', 'approve')
  await app.see(/taken this back/)
  await app.key('Space')
  await still(300)
  await app.see(/0 approved/)
  await app.close()
})

test('what is said of an accepted suggestion goes on being so', LIMIT, async t => {
  const files = ['Books/One [B000000001]/a.m4b', 'Copies/One [B000000001]/a.m4b', 'Books/Two [B000000002]/a.m4b', 'Books/Three [B000000003]/a.m4b']
  const { app, suggest } = await suggesting(t, { files })
  await suggest('Two')
  await suggest('Three', 'rematch', { fields: { title: 'Drei' } })
  const kept = await app.run(`[...document.querySelectorAll('.item-card')].find(c => /This is the one being kept/.test(c.textContent)).querySelector('.path-segments').textContent`)
  const [first, second] = kept.startsWith('Books') ? ['Books', 'Copies'] : ['Copies', 'Books']
  await suggest('One', 'keep_copy', {}, second)
  await app.click('Show them')

  await app.click('Approve this move', card('Two ['))
  await app.see(/Approved\. Nothing is moved until you press Fix\./)
  await app.click('Unapprove', card('Two ['))
  await app.see(/You approved this here\. It is not approved any more\./)
  await app.click('Approve', card('Two ['))
  await app.see(/Approved\. Nothing is moved until you press Fix\./)

  await app.click('Use this match', card('Three ['))
  await app.see(/This match is used now\. The move is not approved yet/)
  // What it had is still to be read, under what that is by now.
  assert.deepEqual(await app.run(`[...(${panelIn('Three [')}).querySelectorAll('.agent-fields tr')].map(row => [...row.children].map(cell => cell.textContent))`),
    [['', 'Before', 'With this match'], ['Title', 'Three', 'Drei']])
  await app.click('Approve', card('Three ['))
  await app.see(/This match is used now, and the move is approved\./)
  await app.click('Edit', card('Three ['))
  await type(app, 'Title', 'Trois')
  await app.click('Apply', dialog)
  await app.see(/You used this match here\. The item has other details now\./)

  // The copy that was approved is not, on its card as well.
  await app.click('Approve', card(`now${first}/One [`))
  await app.click('Keep this copy')
  await app.see(/This is the copy being kept now\./)
  assert.equal(await app.run(`[...document.querySelectorAll('.item-card')].filter(c => c.textContent.includes('One [') && /✓ Approved/.test(c.textContent)).length`), 0)
  await app.click('Keep this one instead', card('This is the copy being kept now.'))
  await app.until(`!/This is the copy being kept now/.test(document.body.innerText)`, 'nothing said of the copy that is not')
  await app.close()
})

test('a second press is not taken for another', LIMIT, async t => {
  const { app, suggest, withdraw } = await suggesting(t)
  const twice = what => app.run(`(() => { const b = ${what}; b.click(); b.click() })()`)
  await twice(`[...document.querySelectorAll('button')].find(b => /^Approve all matching/.test(b.textContent))`)
  await app.see(/4 approved/)
  await still(500)
  assert.doesNotMatch(await app.run(`document.body.innerText`), /items counted/)
  await app.click(/^Unapprove all matching/)
  await app.see(/0 approved/)

  await suggest('One')
  await app.click('Show it')
  await app.see(/Approve this move/)
  await app.holdAnswers('suggestions:accept')
  await twice(buttonIn('One [', 'Approve this move'))
  await app.answersHeld('suggestions:accept', 1)
  await still(200)
  assert.equal(await app.howManyHeld('suggestions:accept'), 1)
  assert.equal(await app.run(`document.querySelector('.agent-refusal')?.textContent ?? null`), null, 'nor is the second one refused')
  await app.letAnswerGo('suggestions:accept')
  await app.see(/Approved\. Nothing is moved until you press Fix\./)

  // One that cannot be accepted any more, which this window has not heard of.
  await suggest('Two')
  await app.click('Show it')
  await app.see(/Approve this move/)
  await app.mute('suggestions:changed', true)
  await withdraw('Two', 'approve')
  await app.click('Approve this move', card('Two ['))
  await app.see(/Nothing was changed\. An agent has taken this back/)
  await app.see(/1 approved/)
  await app.close()
})

test('a key on a button presses that button, and a press on a card leaves the list where it is', LIMIT, async t => {
  const { app, suggest } = await suggesting(t, { files: NUMBERS.map(title => `Books/${title} [${asinOf(title)}]/a.m4b`) })
  // In the order of the list: Five, Four, One, Six, Three, Two.
  await app.run(`document.activeElement.blur(); null`)
  await app.key('j')
  await app.until(cursorOn('Five ['), 'the cursor on Five')
  await focusOn(app, buttonIn('One [', 'Approve'))
  await app.key('Space')
  await app.until(`/✓ Approved/.test([...document.querySelectorAll('.item-card')].find(c => c.textContent.includes('One [')).textContent)`, 'One approved')
  await app.see(/1 approved/)
  await focusOn(app, buttonIn('Four [', 'Edit'))
  await app.key('Enter')
  await app.until(`[...document.querySelectorAll('[role=dialog] input')].some(input => input.value === 'Four')`, 'the drawer of Four')
  await app.click('Cancel', dialog)
  await app.until(`!document.querySelector('[role=dialog]')`, 'the drawer gone')
  // And after that, the keys are for the cursor again.
  await focusOn(app, buttonIn('Four [', 'Ignore'))
  await app.key('j')
  await app.until(cursorOn('Four ['), 'the cursor on Four')
  await app.key('Space')
  await app.see(/2 approved/)
  await app.see(/6 books · 6 need attention/)

  await suggest('Two')
  await app.click('Show it')
  await app.see(/Approve this move/)
  await focusOn(app, buttonIn('Two [', 'Approve this move'))
  await app.key('Enter')
  await app.see(/Approved\. Nothing is moved until you press Fix\./)
  await app.see(/3 approved/)
  assert.equal(await app.run(`!!document.querySelector('[role=dialog]')`), false)

  // The card at the lower edge, of which there is only as much as its first button.
  await app.size(900, 600)
  await app.until('innerHeight === 600', 'the smallest window')
  const at = await app.run(`new Promise(done => requestAnimationFrame(() => {
    const list = document.querySelector('.item-list')
    const button = ${buttonIn('Six [', 'Approve')}
    list.scrollTop += button.getBoundingClientRect().bottom + 6 - list.getBoundingClientRect().bottom
    requestAnimationFrame(() => { const r = button.getBoundingClientRect(); done([r.left + 9, r.top + 9, list.scrollTop]) })
  }))`)
  // Longer than the list stays put after one was accepted.
  await still(300)
  await app.mouse('mouseMove', at[0], at[1])
  await app.mouse('mouseDown', at[0], at[1])
  await still(200)
  assert.equal(await app.run(`document.querySelector('.item-list').scrollTop`), at[2])
  await app.mouse('mouseUp', at[0], at[1])
  await app.see(/4 approved/)
  await app.until(cursorOn('Six ['), 'the cursor on Six')
  // By the keyboard it does scroll to it.
  await app.key('k')
  await app.key('j')
  await app.until(`(() => { const [l, c] = ['.item-list', '.item-card.focused'].map(s => document.querySelector(s).getBoundingClientRect()); return c.bottom <= l.bottom + 1 && c.textContent !== '' })()`, 'the whole card')
  await app.close()
})

test('dismissing all is of what the search has, and the question keeps the keyboard', LIMIT, async t => {
  const { app, suggest } = await suggesting(t)
  for (const title of ['One', 'Two', 'Three']) await suggest(title)
  await app.click(AGENTS)
  await app.until(`document.querySelectorAll('.agent-panel').length === 3`, 'all three')
  await find(app, 'e [')
  await app.until(`document.querySelectorAll('.agent-panel').length === 2`, 'One and Three')
  const opener = `[...document.querySelectorAll('button')].find(b => b.textContent === 'Dismiss all…')`
  await focusOn(app, opener)
  await app.key('Enter')
  await app.see(/Dismiss 2 suggestions\?.*for items matching “e \[/)
  const has = `document.activeElement.closest('[role=dialog]') && document.activeElement.textContent`
  const round = [await app.run(has)]
  for (let n = 0; n < 3; n++) { await app.key('Tab'); await still(50); round.push(await app.run(has)) }
  assert.deepEqual(round, ['Cancel', 'Dismiss 2 suggestions', 'Cancel', 'Dismiss 2 suggestions'])
  await app.key('Escape')
  await app.until(`!document.querySelector('[role=dialog]')`, 'the question gone')
  assert.equal(await app.run(`document.activeElement === ${opener}`), true)
  await app.click('Dismiss all…')
  await app.click('Dismiss 2 suggestions', dialog)
  await app.until(`!document.querySelector('.agent-panel')`, 'both gone')
  await find(app, '')
  await app.until(`document.querySelectorAll('.agent-accept').length === 1`, 'the one that is left')
  await app.see(/Two \[/)
  await app.close()
})

test('an agent that goes on is counted now and then, told of now and then, and pushes nothing about', LIMIT, async t => {
  const { app, suggest, withdraw } = await suggesting(t, { name: `X${'\u0300'.repeat(50)}`, files: NUMBERS.map(title => `Books/${title} [${asinOf(title)}]/a.m4b`) })
  await app.run(`(() => {
    window.told = []
    new MutationObserver(() => window.told.push(document.querySelector('.agent-said').textContent)).observe(document.querySelector('.agent-said'), { childList: true, characterData: true, subtree: true })
  })()`)
  // As long as counting takes a while, it rests for many times that.
  await app.holdAnswers('items:action-counts')
  await suggest('One')
  await app.answersHeld('items:action-counts', 1)
  await still(400)
  await app.letAnswerGo('items:action-counts')
  await app.see(/Agent suggestions 1/)
  await app.holdAnswers('items:action-counts')
  for (const title of ['Two', 'Three', 'Four', 'Five']) { await suggest(title); await still(600) }
  await app.see(/5 suggestions from an agent have come in/)
  assert.equal(await app.howManyHeld('items:action-counts'), 0)
  assert.deepEqual(await app.run(`window.told`), ['1 suggestion from an agent has come in since this list was read.'])
  // The last of them is counted all the same.
  await app.answersHeld('items:action-counts', 1)
  await app.letAnswerGo('items:action-counts')

  await app.click('Show them')
  await app.see(/It fits/)
  // Marks piled on a letter do not reach out of the name.
  assert.deepEqual(await app.run(`(() => { const s = getComputedStyle(document.querySelector('.agent-name')); return [s.display, s.overflowX, s.overflowY] })()`), ['inline-block', 'hidden', 'hidden'])

  // One that is out of date, by an edit, takes no more room than it did.
  const below = await topOf(app, `${panelIn('Four [')}`)
  await app.click('Edit', card('Five ['))
  await type(app, 'Title', 'Cinq')
  await app.click('Apply', dialog)
  await app.see(/so this cannot be accepted any more/)
  assert.ok(Math.abs(await topOf(app, `${panelIn('Four [')}`) - below) < 1, 'nothing below it has moved')
  await app.close()
})

test('a match that leaves the item where it is says so', LIMIT, async t => {
  const { app, suggest } = await suggesting(t)
  await suggest('One', 'rematch', { fields: { author: 'Books' } })
  await app.click('Show it')
  await app.see(/It would stay where it is:/i)
  await app.close()
})

test('a list from which some have gone is paged to its end, with nothing left out', LIMIT, async t => {
  const titles = Array.from({ length: 121 }, (_, i) => `Title ${String(i).padStart(3, '0')}`)
  const asin = i => `B000001${String(i).padStart(3, '0')}`
  const f = fixture(t)
  const root = f.library('Audio', titles.map((title, i) => `Books/${title} [${asin(i)}]/a.m4b`))
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Audio' })
    for (const [i, title] of titles.entries()) cache('audnexus').setById(asin(i), { metadata: book(asin(i), title) })
  })
  const before = await launch(f)
  await before.click('Scan library', library('Audio'))
  await before.see(/Approve all matching \(121\)/)
  await before.close()
  // More than an agent may leave in a minute.
  f.prepare(({ db }) => {
    for (const { id } of db.prepare('SELECT id FROM item').all()) suggestionsRepo.put(db, id, { kind: 'approve', payload: {}, result: null, reason: 'It fits.', agent: 'X' })
  })
  const app = await launch(f)
  const agent = await agentBy(f, await letAgentsIn(app))
  const [{ id }] = (await agent.ask('list_libraries')).libraries
  await app.click('Open library →', library('Audio'))
  await app.click(AGENTS)
  const count = `document.querySelectorAll('.item-card').length`
  await app.until(`${count} === 60`, 'the first page')
  const { items } = await agent.ask('find_items', { library_id: id, query: 'Title 000' })
  await agent.ask('withdraw_suggestion', { item: items[0].item, kind: 'approve' })
  await app.see(/taken this back/)
  await app.until(`(() => { const list = document.querySelector('.item-list'); list.scrollTop = list.scrollHeight; return ${count} === 121 })()`, 'all of them')
  assert.equal(await app.run(`new Set([...document.querySelectorAll('.item-card')].map(c => c.querySelector('.path-segments').textContent)).size`), 121)
  await app.until(`!document.querySelector('.list-more')`, 'the end')
  await app.close()
})

test('the settings hold at once and after a restart, and going back is to what was on show', LIMIT, async t => {
  const f = fixture(t)
  const films = f.library('Films', ['Some Film (2001)/a.mkv'])
  const audio = f.library('Audio', ['Books/One [B000000001]/a.m4b'])
  f.prepare(({ cache, addLibrary }) => {
    addLibrary({ mediaType: 'movies', rootPath: films, name: 'Films' })
    addLibrary({ mediaType: 'audiobooks', rootPath: audio, name: 'Audio' })
    cache('audnexus').setById('B000000001', { metadata: book('B000000001', 'One') })
  })
  const row = text => ({ selector: '.setting-row', text })
  let app = await launch(f)
  await app.click('Scan library', library('Audio'))
  await app.see(/One/)
  await app.menu('Settings…')
  await app.click('Dark', row('Appearance'))
  await app.until(`document.documentElement.dataset.theme === 'dark'`, 'the dark theme')
  await app.click('Jellyfin', row('Media server'))
  await app.see(/Saved\./)

  await app.click('Libraries')
  await app.click('Use that layout', row('Films'))
  await app.see(/“Films” has that layout now/)
  await app.see(/Layout: Title \(Year\) - Edition/)
  await app.click('Settings for Films')
  await app.see(/Library settings/)
  await app.click('Back to libraries')
  await app.click('Back')
  await app.until(`document.querySelectorAll('.item-card').length === 1 && document.body.innerText.includes('One')`, 'the review of the library that was open')

  await app.menu('Settings…')
  await app.click('Accounts')
  await app.until(`(() => {
    const input = document.querySelector('#shared-tmdb')
    if (!input) return false
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'not-a-real-key')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`, 'the box for the key')
  await app.click('Save key')
  await app.see(/Key saved\./)
  assert.equal(await app.run(`document.querySelector('#shared-tmdb').value`), '')
  await app.click('Storage')
  await app.click('Compact')
  await app.see(/Database compacted\./)
  await app.click('Clear', row('Audiobooks'))
  await app.click('Confirm clear Audiobooks')
  await app.see(/Saved lookups for Audiobooks cleared/)
  await app.close()

  app = await launch(f)
  await app.click('Settings')
  await app.until(`[...document.querySelectorAll('[aria-label="Media server"] button')].find(b => b.textContent === 'Jellyfin')?.getAttribute('aria-pressed') === 'true'`, 'what was chosen')
  await app.close()
})

test('an album takes its cover along, as is said before it moves, and undo puts both back', LIMIT, async t => {
  const f = fixture(t)
  const root = f.library('Music', ['Ann/record/cover.jpg'])
  fs.writeFileSync(path.join(root, 'Ann', 'record', 'a.mp3'), id3({ TPE1: 'Ann', TALB: 'Record', TYER: '1980', TIT2: 'Song', TRCK: '1' }))
  f.prepare(({ addLibrary }) => { addLibrary({ mediaType: 'music', rootPath: root, name: 'Music' }) })
  const before = filesIn(root)
  const app = await launch(f)
  await app.click('Scan library', library('Music'))
  await app.click('Approve', card('Song'))
  await app.click('Fix 1 item')
  await app.see(/1 other thing goes along/)
  assert.deepEqual(filesIn(root), before)
  await app.click('Move 1 file', dialog)
  await app.see(/1 other thing in their folders went along/)
  assert.deepEqual(Object.keys(filesIn(root)).sort(), ['Ann/1980 - Record/01 - Song.mp3', 'Ann/1980 - Record/cover.jpg'])
  await app.click('Undo 2 moves')
  await app.click('Confirm revert of 2')
  await app.see(/Reverted 2 of 2 moves/)
  assert.deepEqual(filesIn(root), before)
  await app.close()
})
