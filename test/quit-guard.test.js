const test = require('node:test')
const assert = require('node:assert/strict')

const { createDiskWork } = require('../src/main/disk-work')
const { createQuitGuard, question, FINISH, STOP, STAY } = require('../src/main/quit-guard')

const tick = () => new Promise(resolve => setImmediate(resolve))

function setup() {
  const work = createDiskWork()
  const asked = []
  let quits = 0
  const guard = createQuitGuard({
    work,
    ask: options => new Promise((resolve, reject) => asked.push({ options, resolve, reject })),
    quit: () => { quits++ },
  })
  let job
  let finish
  const running = () => work.run({ libraryId: 1, libraryName: 'Films', kind: 'move' }, j => {
    job = j
    return new Promise((resolve, reject) => { finish = { resolve, reject } })
  })
  return { work, guard, asked, running, quits: () => quits, job: () => job, finish: () => finish }
}

test('quit guard: with nothing being moved, quitting is just quitting', () => {
  const { guard, asked } = setup()
  assert.equal(guard.holds(), false)
  assert.equal(asked.length, 0)
})

test('quit guard: "Finish, then quit" lets the work end and then goes', async () => {
  const s = setup()
  const done = s.running()
  assert.equal(s.guard.holds(), true)
  await tick()
  s.asked[0].resolve(FINISH)
  await tick()
  assert.deepEqual([s.job().stopping, s.quits()], [false, 0])
  s.finish().resolve()
  await done
  assert.equal(s.quits(), 1)
  assert.equal(s.guard.holds(), false, 'and nothing holds that quit back')
})

test('quit guard: "Stop and quit" asks the work to stop, and still waits for it', async () => {
  const s = setup()
  const done = s.running()
  s.guard.holds()
  await tick()
  s.asked[0].resolve(STOP)
  await tick()
  assert.deepEqual([s.job().stopping, s.quits()], [true, 0])
  s.finish().resolve()
  await done
  assert.equal(s.quits(), 1)
})

test('quit guard: "Don\'t quit" stays, and also takes back an earlier answer', async () => {
  const s = setup()
  const done = s.running()
  for (const choice of [FINISH, STAY]) {
    assert.equal(s.guard.holds(), true)
    await tick()
    s.asked.at(-1).resolve(choice)
    await tick()
  }
  s.finish().resolve()
  await done
  assert.equal(s.quits(), 0)
})

test('quit guard: one question at a time, and it is never a trap', async () => {
  const s = setup()
  const done = s.running()
  assert.equal(s.guard.holds(), true)
  await tick()
  assert.equal(s.guard.holds(), true)
  await tick()
  assert.equal(s.asked.length, 1)
  s.finish().resolve()
  await done
  assert.equal(s.quits(), 0, 'not while the question is still open')
  assert.equal(s.guard.holds(), false, 'but asking again quits')
  s.asked[0].resolve(FINISH)
  await tick()
  assert.equal(s.quits(), 1)
})

test('quit guard: a question that cannot be shown, and work that fails, still end in quitting', async () => {
  const s = setup()
  const done = s.running()
  s.guard.holds()
  await tick()
  s.asked[0].reject(new Error('no display'))
  await tick()
  s.finish().reject(new Error('NAS gone'))
  await assert.rejects(done, /NAS gone/)
  assert.equal(s.quits(), 1)
})

test('quit guard: the question says what is running, where, and how far it is', () => {
  const films = { libraryName: 'Films', kind: 'move', current: 41, total: 3000 }
  assert.equal(question([films]).message, 'Snail Wrangler is still moving files in “Films” (41 of 3,000).')
  assert.equal(question([{ ...films, kind: 'undo' }]).message, 'Snail Wrangler is still undoing moves in “Films” (41 of 3,000).')
  assert.equal(question([films, { ...films, libraryName: 'TV' }]).message, 'Snail Wrangler is still moving files in “Films” and “TV”.')
  const { buttons, defaultId, cancelId } = question([films])
  assert.deepEqual([buttons[defaultId], buttons[cancelId]], ['Finish, then quit', "Don't quit"])
})

test('disk work: one change at a time per library, and a failed one lets go', async () => {
  const work = createDiskWork()
  const job = (libraryId, fn) => work.run({ libraryId, libraryName: `L${libraryId}`, kind: 'move' }, fn)
  let end
  const first = job(1, () => new Promise(resolve => { end = resolve }))
  await assert.rejects(job(1, () => {}), /"L1" is still being changed/)
  await job(2, () => {})
  assert.equal(work.busy(), true)
  end()
  await first
  await assert.rejects(job(1, () => { throw new Error('no') }), /no/)
  assert.equal(work.busy(), false)
})

test('quit guard: a clean-up is called one, and is not said to be undoable', () => {
  const { message, detail } = question([{ libraryId: 1, libraryName: 'Films', kind: 'clean', current: 3, total: 9 }])
  assert.equal(message, 'Snail Wrangler is still deleting system files in “Films” (3 of 9).')
  assert.doesNotMatch(detail, /undone|undo/)
})
