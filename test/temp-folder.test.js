const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const SETUP = path.join(__dirname, 'support/temp.js')
const LOOK = `console.log(require('node:os').tmpdir())`
const run = (env, script = LOOK) =>
  execFileSync(process.execPath, ['--require', SETUP, '-e', script], { env: { ...process.env, ...env }, encoding: 'utf8' }).trim()

// Somewhere for a run of its own, whether or not this one was started with it.
function nowhere(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-temp-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, env: { SW_TESTS_TEMP: '', TMPDIR: dir, TEMP: dir, TMP: dir } }
}

test('temp folder: a run has one of its own, and takes it away with all that is in it', t => {
  const { dir, env } = nowhere(t)
  const used = run(env, `
    const dir = require('node:os').tmpdir()
    require('node:fs').writeFileSync(require('node:path').join(dir, 'left-behind'), '')
    console.log(dir)`)
  assert.equal(path.dirname(used), dir)
  assert.match(path.basename(used), /^sw-tests-.{6}$/)
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('temp folder: a process that inherits one uses it, and leaves it there', t => {
  const { dir, env } = nowhere(t)
  assert.equal(run({ ...env, SW_TESTS_TEMP: dir }), dir)
  assert.ok(fs.existsSync(dir))
})

test('temp folder: one named that has gone is not used', t => {
  const { dir, env } = nowhere(t)
  assert.equal(path.dirname(run({ ...env, SW_TESTS_TEMP: path.join(dir, 'gone') })), dir)
})
