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
async function agentBy(f, setup) {
  const stdio = ['pipe', 'pipe', 'pipe']
  const { command, args, env } = setup.startsWith('{') ? JSON.parse(setup).mcpServers['snail-wrangler'] : {}
  const child = command ? spawn(command, args, { env: { ...process.env, ...env }, stdio }) : spawn(setup, { shell: true, stdio })
  let said = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { said += chunk })
  child.stdin.on('error', () => {})
  const ended = new Promise(resolve => child.on('close', code => resolve({ code, said })))
  // One whose app has gone goes by itself.
  f.atEnd(() => { child.stdin.end() })
  const client = connect({ send: child.stdin, receive: child.stdout })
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
  await app.see(/Agents you connect can read your audiobook and music libraries: file names, folder paths and what they were matched to\. If an agent uses a cloud model, those are sent to it\. Agents can start scans and look titles up online\. They cannot move files or approve anything\. A scan that an agent has started carries on after this is turned off\. You can cancel it in the library\. Film and television libraries are not shown to them, because TMDB's terms do not allow its data to be used with AI\./)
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
