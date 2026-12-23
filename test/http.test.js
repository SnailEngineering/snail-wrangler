const test = require('node:test')
const assert = require('node:assert/strict')
const { getJson, rateLimiter, retryAfterMs } = require('../src/main/http')
const { withProvider } = require('./support/providers')

// Four callers arriving at once used to compute their wait from the same
// "last request" and fire together after one interval.
test('rate limiter: callers arriving together are spaced out, one interval apart', async () => {
  const start = Date.now()
  const fired = []
  // A shorter interval would make this a slow test; real time keeps it honest.
  const quick = rateLimiter(50)
  await Promise.all([0, 1, 2, 3].map(async () => { await quick(); fired.push(Date.now() - start) }))
  fired.sort((a, b) => a - b)
  for (let i = 1; i < fired.length; i++) {
    assert.ok(fired[i] - fired[i - 1] >= 45, `call ${i} came ${fired[i] - fired[i - 1]} ms after the one before`)
  }
})

test('rate limiter: the first call is not made to wait', async () => {
  const waits = []
  const sleep = async ms => { waits.push(ms) }
  const throttle = rateLimiter(1000, { now: () => 5000, sleep })
  await throttle()
  assert.deepEqual(waits, [])
  await throttle()
  assert.deepEqual(waits, [1000], 'and the next one is')
})

test('retry-after: seconds, a date, or a short default', () => {
  assert.equal(retryAfterMs('3'), 3000)
  assert.equal(retryAfterMs(new Date(10_000).toUTCString(), 4_000), 6000)
  assert.equal(retryAfterMs(undefined), 2000)
  assert.equal(retryAfterMs('soon'), 2000)
  assert.equal(retryAfterMs('-5'), 2000)
  assert.equal(retryAfterMs('3600'), 60000, 'never longer than a minute')
})

for (const status of [200, 404]) {
  test(`get: a ${status} dropped partway through its body is an error, not a wait for ever`, { timeout: 5000 }, async () => {
    await withProvider((req, res) => {
      res.writeHead(status, { 'Content-Length': 1000 })
      res.write('{"title":')
      setTimeout(() => res.destroy(), 20)
    }, async () => {
      const res = await getJson('https://provider.test/x')
      assert.ok(res.error)
      assert.equal(res.notFound, undefined, 'the reason for a 404 was in the body that was lost')
    })
  })
}

test('get: a character split across two chunks arrives whole', { timeout: 5000 }, async () => {
  const body = Buffer.from(JSON.stringify({ title: 'Les Mis\u00e9rables', author: '\u6751\u4e0a\u6625\u6a39' }))
  const split = body.indexOf(0xc3) + 1
  await withProvider((req, res) => {
    res.writeHead(200, { 'Content-Length': body.length })
    res.write(body.subarray(0, split))
    setTimeout(() => res.end(body.subarray(split)), 50)
  }, async () => {
    const { data } = await getJson('https://provider.test/x')
    assert.deepEqual(data, { title: 'Les Mis\u00e9rables', author: '\u6751\u4e0a\u6625\u6a39' })
  })
})
