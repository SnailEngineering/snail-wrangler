const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const audiobooks = require('../src/main/media').get('audiobooks')
const { open } = require('../src/main/db')
const cacheRepo = require('../src/main/db/repo/cache')
const { withProvider } = require('./support/providers')

// What one Audible store says is about that store. Every request here goes to a
// local server standing in for Audnexus and Audible.

function freshCache() {
  const db = open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-region-')), 'db'))
  return { db, cache: cacheRepo.forProvider(db, 'audnexus') }
}

const folder = (folderName, asin = null) => ({
  folderName, asin, relativePath: folderName, segments: [folderName],
})
const product = (asin, title) => ({ asin, title, authors: [{ name: 'Some Author' }] })
const json = (res, body, status = 200) => { res.writeHead(status); res.end(JSON.stringify(body)) }

test('region: a miss or a match in one store does not answer for another', async () => {
  const { db, cache } = freshCache()
  const asked = []
  const stores = {
    'api.audible.com': { 'Only In America': product('B0000000US', 'Only In America') },
    'api.audible.co.uk': { 'Only In Britain': product('B0000000UK', 'Only In Britain') },
  }
  await withProvider((req, res) => {
    const host = req.headers['x-host']
    const title = new URL(req.url, 'http://x').searchParams.get('keywords')
    asked.push(`${host} ${title}`)
    const found = stores[host][title]
    json(res, { products: found ? [found] : [] })
  }, async () => {
    const find = async (title, region) =>
      (await audiobooks.identify(folder(title), cache, { region })).metadata?.asin ?? null

    assert.equal(await find('Only In Britain', 'us'), null)
    assert.equal(await find('Only In Britain', 'uk'), 'B0000000UK')
    assert.equal(await find('Only In America', 'us'), 'B0000000US')
    assert.equal(await find('Only In America', 'uk'), null)
    assert.equal(asked.length, 4)

    // Each store's answer is still remembered for that store.
    assert.equal(await find('Only In Britain', 'us'), null)
    assert.equal(await find('Only In America', 'uk'), null)
    assert.equal(asked.length, 4, 'nothing was asked twice')
  })
  db.close()
})

test('region: an ASIN one store has never heard of is still asked of another', async () => {
  const { db, cache } = freshCache()
  cache.setById('B0000000UK', { metadata: null, notFound: true, reason: 'book_not_found' })
  const asked = []
  await withProvider((req, res) => {
    asked.push(req.url)
    json(res, product('B0000000UK', 'Only In Britain'))
  }, async () => {
    const item = folder('Only In Britain [B0000000UK]', 'B0000000UK')
    assert.equal((await audiobooks.identify(item, cache, { region: 'uk' })).metadata?.title, 'Only In Britain')
    assert.deepEqual(asked, ['/books/B0000000UK?region=uk'])

    // A book that was found is the same book for everyone.
    const us = await audiobooks.identify(item, cache, { region: 'us' })
    assert.equal(us.metadata?.title, 'Only In Britain')
    assert.equal(asked.length, 1)
  })
  db.close()
})

test('region: a refresh that finds nothing in one store leaves the others their hit', async () => {
  const { db, cache } = freshCache()
  const old = new Date(Date.now() - 100 * 86400000).toISOString()
  cacheRepo.set(db, 'audnexus', 'id', 'B0000000US', { metadata: product('B0000000US', 'X') }, { fetchedAt: old })
  await withProvider((req, res) => json(res, { error: { code: 'BOOK_NOT_FOUND' } }, 404), () =>
    audiobooks.refreshById('B0000000US', cache, { region: 'uk' }))

  assert.equal(cache.getById('B0000000US').metadata.title, 'X')
  assert.equal(cache.getById('B0000000US', 'uk').notFound, true)
  db.close()
})
