const test = require('node:test')
const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const { serve } = require('../src/agent/protocol')
const { connect } = require('./support/mcp')
const { until } = require('./support/door')

// How calls are taken when an agent makes many at once.
async function agent(t, call, era) {
  const [input, output] = [new PassThrough(), new PassThrough()]
  const tool = { name: 'work', title: 'Work', description: 'Works.', inputSchema: { type: 'object' }, annotations: {}, call }
  const handle = serve({ info: { name: 'test', version: '1' }, instructions: '', tools: [tool], input, output })
  t.after(() => handle.close())
  const client = connect({ send: input, receive: output, era })
  await client.open()
  return { ...client, input, handle }
}
const said = text => ({ content: [{ type: 'text', text }] })

test('turns: four calls of an agent at once, the rest in the order they came', async t => {
  for (const era of ['handshake', 'newest']) {
    let running = 0
    let most = 0
    const began = []
    const { call } = await agent(t, async ({ n }) => {
      began.push(n)
      most = Math.max(most, ++running)
      await new Promise(resolve => setTimeout(resolve, 2))
      running--
      if (n === 7) throw new Error('seven')
      return said(String(n))
    }, era)
    const answers = await Promise.all(Array.from({ length: 50 }, (_, n) => call('work', { n })))
    assert.equal(most, 4)
    assert.deepEqual(began, Array.from({ length: 50 }, (_, n) => n))
    assert.deepEqual(answers.map(a => a.content[0].text), answers.map((_, n) => (n === 7 ? 'seven' : String(n))), 'one that fails holds up none')
  }
})

test('turns: past a hundred waiting, a call is told so at once', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const { call } = await agent(t, async () => { await gate; return said('done') })
  const answers = Array.from({ length: 120 }, () => call('work'))
  const refused = await Promise.all(answers.slice(104))
  for (const answer of refused) {
    assert.equal(answer.isError, true)
    assert.match(answer.content[0].text, /too many calls waiting/i)
  }
  release()
  assert.ok((await Promise.all(answers.slice(0, 104))).every(answer => answer.content[0].text === 'done'))
  assert.equal((await call('work')).content[0].text, 'done', 'and there is room again')
})

test('turns: a call that keeps the app busy lets everything else have a turn, another agent first', async t => {
  const order = []
  const busy = who => async () => {
    order.push(who)
    const until = performance.now() + 5
    while (performance.now() < until);
    return said('done')
  }
  const [one, two] = [await agent(t, busy('one')), await agent(t, busy('two'))]
  let turns = 0
  const tick = setInterval(() => turns++, 1)
  t.after(() => clearInterval(tick))
  const many = Array.from({ length: 80 }, () => one.call('work'))
  await until(() => order.length > 0, 'the first of them')
  await two.call('work')
  assert.ok(order.indexOf('two') < 40, `it waited for ${order.indexOf('two')}`)
  await Promise.all(many)
  assert.ok(turns >= 10, `${turns} turns`)
})

test('turns: what an agent that has gone was waiting for is never begun', async t => {
  for (const leave of [one => one.input.end(), one => one.handle.close()]) {
    let began = 0
    let release
    const gate = new Promise(resolve => { release = resolve })
    const one = await agent(t, async () => { began++; await gate; return said('done') })
    for (let i = 0; i < 20; i++) one.call('work')
    await until(() => began === 4, 'the first of them')
    leave(one)
    await new Promise(resolve => setTimeout(resolve, 20))
    release()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(began, 4)
  }
})
