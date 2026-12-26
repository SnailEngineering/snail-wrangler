const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { shelf, temp } = require('./support/shelf')
const { APP_SETTINGS, layoutForServer } = require('../src/shared/app-settings.mjs')
const mediaTypes = require('../src/main/media')
const settingsRepo = require('../src/main/db/repo/settings')
const cacheRepo = require('../src/main/db/repo/cache')

test('app settings: each starts as one of its own choices, and nothing else is saved', async () => {
  for (const s of APP_SETTINGS) assert.ok(s.options.some(o => o.value === s.default), s.id)
  const h = await shelf(['One [B000000001]'])
  const before = await h.invoke('settings:get')
  for (const patch of [{ safeConfidence: 0.5 }, { keepScans: 0 }, { cacheDays: '90' }, { theme: 'pink' }, { keepScans: 5, theme: 'pink' }]) {
    await assert.rejects(h.invoke('settings:set', patch), /not one of the choices/)
  }
  assert.deepEqual(await h.invoke('settings:get'), before, 'and one that is refused takes the rest with it')
  settingsRepo.set(h.db, 'safeConfidence', 0.1)
  assert.equal((await h.invoke('settings:get')).safeConfidence, 0.9, 'nor is one believed that got in some other way')
})

test('app settings: safe fixes are as sure as was asked, in the count and in the click', async () => {
  const h = await shelf()
  h.db.prepare("UPDATE item SET confidence = 0.92 WHERE rel_path LIKE '%One%'").run()
  h.db.prepare("UPDATE item SET confidence = 1 WHERE rel_path NOT LIKE '%One%'").run()
  const counts = () => h.invoke('items:action-counts', h.scanId, { filter: 'all' })
  assert.equal((await counts()).safe, 3)
  await h.invoke('settings:set', { safeConfidence: 0.95 })
  const { safe, sets } = await counts()
  assert.equal(safe, 2)
  assert.equal(await h.invoke('items:approve-matching', h.scanId, { filter: 'all', mode: 'safe', expected: sets.safe }), 2)
  assert.ok((await h.invoke('items:approved', h.scanId)).every(i => !i.folderName.startsWith('One')))
})

test('app settings: a click counted before they became stricter does not take what was let go', async () => {
  const h = await shelf()
  h.db.prepare('UPDATE item SET confidence = 0.92').run()
  const { sets } = await h.invoke('items:action-counts', h.scanId, { filter: 'all' })
  await h.invoke('settings:set', { safeConfidence: 1 })
  await assert.rejects(h.invoke('items:approve-matching', h.scanId, { filter: 'all', mode: 'safe', expected: sets.safe }), /Nothing was changed/)
  assert.equal((await h.invoke('items:approved', h.scanId)).length, 0)
})

test('app settings: as many scans are kept as was asked', async () => {
  const h = await shelf(['One [B000000001]'])
  const kept = () => h.db.prepare('SELECT count(*) AS n FROM scan WHERE library_id = ?').get(h.library.id).n
  for (let i = 0; i < 3; i++) await h.scan()
  assert.equal(kept(), 3)
  await h.invoke('settings:set', { keepScans: 1 })
  await h.scan()
  assert.equal(kept(), 1)
})

test('app settings: how old a lookup may get is what was chosen', async () => {
  const h = await shelf(['One [B000000001]'])
  const old = new Date(Date.now() - 60 * 86400000).toISOString()
  cacheRepo.set(h.db, 'audnexus', 'id', 'X', { metadata: { title: 'X' } }, { fetchedAt: old })
  assert.ok(!cacheRepo.forProvider(h.db, 'audnexus').getById('X').stale)
  assert.ok(!cacheRepo.forProvider(h.db, 'audnexus', { days: 90 }).getById('X').stale)
  assert.ok(cacheRepo.forProvider(h.db, 'audnexus', { days: 30 }).getById('X').stale)
})

test('app settings: a new library has the layout its server reads, and the others keep theirs', async () => {
  const h = await shelf(['One [B000000001]'])
  const add = async (mediaType, rootPath = temp(mediaType)) => (await h.invoke('libraries:add', { mediaType, rootPath })).library
  const root = temp('films')
  const first = await add('movies', root)
  await h.invoke('settings:set', { mediaServer: 'jellyfin' })
  assert.equal((await add('movies')).layout, 'jellyfin')
  assert.equal((await add('movies', root)).layout, first.layout, 'one that was there already is only opened')
  assert.equal((await add('music')).layout, first.layout, 'a type with nothing to say of servers has its own first')
  await h.invoke('settings:set', { mediaServer: 'plex' })
  assert.equal((await add('movies')).layout, first.layout)
})

test('app settings: a layout is only suggested where the one in use is not already right', () => {
  const movies = mediaTypes.get('movies')
  const id = (server, layout) => layoutForServer(movies, server, layout)?.id ?? null
  assert.equal(id('jellyfin', null), 'jellyfin')
  assert.equal(id('jellyfin', 'jellyfin-tmdb'), null)
  assert.equal(id('plex', null), null)
  assert.equal(id('plex', 'jellyfin'), 'plex')
  assert.equal(id('none', null), null)
  assert.equal(id('jellyfin', '{title} by hand'), null, 'nobody\'s own pattern is second-guessed')
})

test('storage: what is kept is counted, one cache is cleared alone, and the file is compacted', async () => {
  const h = await shelf()
  cacheRepo.set(h.db, 'tmdb', 'id', '1', { metadata: { title: 'A film' } })
  const { database, caches, version } = await h.invoke('storage:get')
  assert.match(version, /^\d+\.\d+/)
  assert.ok(fs.existsSync(database.path) && database.bytes > 0)
  assert.equal(caches.find(c => c.id === 'audnexus').count, 3)
  const after = await h.invoke('storage:clear-cache', 'audnexus')
  assert.equal(after.caches.find(c => c.id === 'audnexus').count, 0)
  assert.equal(after.caches.find(c => c.id === 'tmdb').count, 1)
  await assert.rejects(h.invoke('storage:clear-cache', 'nothing'), /no such cache/)
  await h.invoke('storage:compact')
  assert.equal((await h.items(h.scanId)).length, 3, 'with everything still there')
})

test('storage: the file is not compacted during a scan', async () => {
  const h = await shelf()
  const scan = h.invoke('library:scan', h.library.id)
  await assert.rejects(h.invoke('storage:compact'), /is running/)
  await scan
})

test('accounts: a key is saved for all without a library in hand, and never comes back', async () => {
  const h = await shelf(['One [B000000001]'])
  const [tmdb] = await h.invoke('credentials:shared')
  assert.equal(tmdb.set, false)
  await assert.rejects(h.invoke('credentials:set-shared', 'tmdb', '  '), /Type the key/)
  await assert.rejects(h.invoke('credentials:set-shared', 'other', 'x'), /No library uses/)
  const answer = await h.invoke('credentials:set-shared', 'tmdb', 'SECRET')
  assert.equal(answer.find(c => c.id === 'tmdb').set, true)
  const { library } = await h.invoke('libraries:add', { mediaType: 'movies', rootPath: temp('films') })
  assert.deepEqual(library.credentialsSet, ['tmdbApiKey'])
  assert.ok(!JSON.stringify([answer, library, await h.invoke('settings:get'), await h.invoke('storage:get')]).includes('SECRET'))
})
