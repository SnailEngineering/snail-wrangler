const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const secrets = require('../src/main/secrets')
const session = require('../src/main/session')
const librariesRepo = require('../src/main/db/repo/libraries')
const settingsRepo = require('../src/main/db/repo/settings')
const { open } = require('../src/main/db')

const keychain = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from([...s].reverse().join('')), decryptString: b => {
  if (String(b).startsWith('!')) throw new Error('wrong keychain')
  return [...String(b)].reverse().join('')
} }
const fresh = () => { secrets.useBackend(keychain); return open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-shared-')), 'a.db')) }
test.afterEach(() => secrets.useBackend(null))
let n = 0
const add = (db, mediaType, key, scope) => session.addLibrary(db, {
  mediaType, rootPath: `/lib/${n++}`, name: mediaType,
  options: key ? { tmdbApiKey: key } : {}, credentialScope: scope ? { tmdbApiKey: scope } : undefined,
}).library
const keyOf = (db, l) => session.libraryOr(db, l.id).options.tmdbApiKey
const stored = (db, l) => librariesRepo.get(db, l.id).options.tmdbApiKey

test('shared key: one typed for a film library is a television library\'s too, sealed and never shown', () => {
  const db = fresh()
  const films = add(db, 'movies', 'k-1', 'shared')
  const shows = add(db, 'tv')
  assert.deepEqual([keyOf(db, films), keyOf(db, shows), stored(db, films)], ['k-1', 'k-1', undefined])
  const cards = session.libraryCards(db)
  assert.deepEqual(cards.map(c => c.state.id), ['never_scanned', 'never_scanned'])
  const shown = JSON.stringify([cards.map(session.forRenderer), session.sharedCredentials(db), session.globalSettings(db)])
  assert.ok(!shown.includes('k-1'))
  assert.deepEqual(session.forRenderer(cards[1]).credentialsSet, ['tmdbApiKey'])
  assert.ok(!JSON.stringify(settingsRepo.all(db)).includes('k-1'))
  assert.deepEqual(session.sharedCredentials(db), [{ id: 'tmdb', set: true, usedBy: ['movies', 'tv'] }])
  db.close()
})

test('shared key: a library\'s own comes first, and outlives the shared one', () => {
  const db = fresh()
  const films = add(db, 'movies', 'k-1', 'shared')
  const shows = add(db, 'tv', 'k-2', 'own')
  const late = add(db, 'tv', 'k-3', 'shared')
  assert.deepEqual([keyOf(db, films), keyOf(db, shows), keyOf(db, late)], ['k-1', 'k-2', 'k-3'], 'adding one never replaces the shared key')
  session.forgetSharedCredential(db, 'tmdb')
  assert.deepEqual([keyOf(db, films), keyOf(db, shows)], [undefined, 'k-2'])
  assert.equal(session.libraryCards(db)[0].state.id, 'not_configured')
  db.close()
})

test('shared key: a library can go over to it, replace it, or leave it', () => {
  const db = fresh()
  const films = add(db, 'movies', 'k-1', 'own')
  const shows = add(db, 'tv')
  const save = (l, key, scope) => session.updateLibrary(db, l.id, { options: { tmdbApiKey: key }, credentialScope: { tmdbApiKey: scope } })
  assert.throws(() => save(shows, '', 'own'), /Type the TMDB API key/)
  save(films, '', 'shared')
  assert.deepEqual([keyOf(db, films), keyOf(db, shows), stored(db, films)], ['k-1', 'k-1', undefined])
  save(shows, 'k-2', 'shared')
  assert.equal(keyOf(db, films), 'k-2')
  save(films, 'k-3', 'own')
  assert.deepEqual([keyOf(db, films), keyOf(db, shows)], ['k-3', 'k-2'])
  save(films, '', 'shared')
  assert.deepEqual([keyOf(db, films), stored(db, films)], ['k-2', undefined])
  assert.equal(librariesRepo.get(db, films.id).options.foldFlatFiles, false, 'the rest of its options are kept')
  db.close()
})

test('shared key: keys saved before are shared once, and only where they agree', () => {
  for (const [keys, adopted] of [[['k-1', 'k-1'], 2], [['k-1', 'k-2'], 0], [['k-1'], 1]]) {
    const db = fresh()
    const libraries = keys.map((k, i) => add(db, i ? 'tv' : 'movies', k))
    const before = libraries.map(l => keyOf(db, l))
    assert.equal(session.adoptSharedCredentials(db), adopted)
    assert.deepEqual(libraries.map(l => keyOf(db, l)), before)
    session.forgetSharedCredential(db, 'tmdb')
    add(db, 'tv', 'k-9')
    assert.equal(session.adoptSharedCredentials(db), 0, 'never again')
    db.close()
  }
  const db = fresh()
  const films = add(db, 'movies', 'k-1')
  librariesRepo.update(db, films.id, { options: { tmdbApiKey: `sealed:v1:${Buffer.from('!x').toString('base64')}` } })
  assert.equal(session.adoptSharedCredentials(db), 0)
  assert.equal(settingsRepo.has(db, 'shared_credentials_decided'), false, 'a key that will not open today is asked again')
  db.close()
})

test('shared key: it goes with the last library that could use it, and is sealed at startup', () => {
  const db = fresh()
  secrets.useBackend(null)
  const films = add(db, 'movies', 'k-1', 'shared')
  const shows = add(db, 'tv')
  add(db, 'music')
  secrets.useBackend(keychain)
  session.sealStoredCredentials(db)
  assert.ok(secrets.isSealed(settingsRepo.get(db, 'shared_credentials').tmdb))
  session.removeLibrary(db, films.id)
  assert.equal(keyOf(db, shows), 'k-1')
  session.removeLibrary(db, shows.id)
  assert.deepEqual(settingsRepo.get(db, 'shared_credentials'), {})
  db.close()
})

const unopenable = `sealed:v1:${Buffer.from('!x').toString('base64')}`

test('shared key: one the keychain will not open is not written over', () => {
  const db = fresh()
  settingsRepo.set(db, 'shared_credentials', { tmdb: unopenable })
  const films = add(db, 'movies', 'k-1', 'shared')
  assert.deepEqual([keyOf(db, films), settingsRepo.get(db, 'shared_credentials').tmdb], ['k-1', unopenable])
  session.updateLibrary(db, films.id, { options: {}, credentialScope: { tmdbApiKey: 'shared' } })
  assert.equal(keyOf(db, films), 'k-1', 'its own is not dropped for one nobody can use')
  assert.equal(settingsRepo.get(db, 'shared_credentials').tmdb, unopenable)
  db.close()
})

test('shared key: saving a library whose own key will not open today keeps it', () => {
  const db = fresh()
  add(db, 'movies', 'k-1', 'shared')
  const shows = add(db, 'tv')
  librariesRepo.update(db, shows.id, { options: { tmdbApiKey: unopenable } })
  session.updateLibrary(db, shows.id, { name: 'Renamed', options: {}, credentialScope: { tmdbApiKey: 'shared' } })
  assert.equal(stored(db, shows), unopenable)
  assert.equal(keyOf(db, shows), 'k-1')
  db.close()
})

test('shared key: a key typed while nothing could be decided does not end the asking', () => {
  const db = fresh()
  const films = add(db, 'movies', 'k-1')
  const shows = add(db, 'tv')
  librariesRepo.update(db, shows.id, { options: { tmdbApiKey: unopenable } })
  assert.equal(session.adoptSharedCredentials(db), 0)
  const late = add(db, 'tv', 'k-2', 'shared')
  librariesRepo.update(db, shows.id, { options: {} })
  assert.equal(session.adoptSharedCredentials(db), 0, 'they differ')
  assert.deepEqual([keyOf(db, films), keyOf(db, late)], ['k-1', 'k-2'])
  assert.equal(settingsRepo.has(db, 'shared_credentials_decided'), true)
  db.close()
})

test('shared key: a crash partway through adopting loses nothing', t => {
  const db = fresh()
  const films = add(db, 'movies', 'k-1')
  const shows = add(db, 'tv', 'k-1')
  const real = librariesRepo.update
  let n = 0
  t.mock.method(librariesRepo, 'update', (...args) => {
    if (++n === 2) throw new Error('died')
    return real(...args)
  })
  assert.throws(() => session.adoptSharedCredentials(db), /died/)
  t.mock.restoreAll()
  assert.deepEqual([keyOf(db, films), keyOf(db, shows)], ['k-1', 'k-1'])
  assert.deepEqual(session.sharedCredentials(db)[0].usedBy, [])
  assert.equal(session.adoptSharedCredentials(db), 2)
  db.close()
})
