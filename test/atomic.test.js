const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { writeFileAtomic } = require('../src/main/atomic')

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'abs-atomic-'))
}

test('writeFileAtomic: writes a new file', () => {
  const target = path.join(tmpDir(), 'out.json')
  writeFileAtomic(target, '{"a":1}')
  assert.equal(fs.readFileSync(target, 'utf8'), '{"a":1}')
})

test('writeFileAtomic: creates missing parent directories', () => {
  const target = path.join(tmpDir(), 'nested', 'deeper', 'out.json')
  writeFileAtomic(target, 'hello')
  assert.equal(fs.readFileSync(target, 'utf8'), 'hello')
})

test('writeFileAtomic: replaces existing content completely', () => {
  const target = path.join(tmpDir(), 'out.json')
  writeFileAtomic(target, 'a-much-longer-original-value')
  writeFileAtomic(target, 'short')
  assert.equal(fs.readFileSync(target, 'utf8'), 'short')
})

test('writeFileAtomic: leaves no temporary files behind', () => {
  const dir = tmpDir()
  writeFileAtomic(path.join(dir, 'out.json'), 'x')
  assert.deepEqual(fs.readdirSync(dir), ['out.json'])
})

test('writeFileAtomic: a failed write leaves the previous file intact', () => {
  const dir = tmpDir()
  const target = path.join(dir, 'out.json')
  writeFileAtomic(target, 'original')

  // A directory cannot be stringified into the file, and the throw must not
  // take the existing content with it — the whole point of the temp+rename.
  assert.throws(() => writeFileAtomic(target, { not: 'a string' }))

  assert.equal(fs.readFileSync(target, 'utf8'), 'original')
  assert.deepEqual(fs.readdirSync(dir), ['out.json'], 'no temp file left over')
})

test('writeFileAtomic: a file with a mode has it from the start, and is never one that was there', { skip: process.platform === 'win32' }, t => {
  const dir = tmpDir()
  const target = path.join(dir, 'secret.json')
  const tmp = path.join(dir, `.secret.json.${process.pid}.tmp`)
  fs.writeFileSync(target, 'old', { mode: 0o644 })
  fs.writeFileSync(tmp, 'left by a crash', { mode: 0o644 })
  const before = process.umask(0)
  t.after(() => process.umask(before))
  const { openSync } = fs
  const modes = []
  t.mock.method(fs, 'openSync', (...args) => {
    const fd = openSync(...args)
    modes.push(fs.fstatSync(fd).mode & 0o777)
    return fd
  })
  writeFileAtomic(target, 'secret', { mode: 0o600 })
  assert.deepEqual([modes, fs.statSync(target).mode & 0o777, fs.readFileSync(target, 'utf8')], [[0o600], 0o600, 'secret'])
  assert.deepEqual(fs.readdirSync(dir), ['secret.json'])
})
