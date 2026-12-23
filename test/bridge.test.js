const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

const registered = []
const realLoad = Module._load
Module._load = function (request, ...rest) {
  return request === 'electron'
    ? { ipcMain: { handle: channel => registered.push(channel) }, dialog: {}, nativeTheme: {} }
    : realLoad.call(this, request, ...rest)
}
const { registerHandlers } = require('../src/main/ipc')
const { open } = require('../src/main/db')
Module._load = realLoad

test('bridge: every channel the preload calls has one handler, and there is no other', () => {
  const db = open(':memory:')
  registerHandlers(() => null, db)
  const preload = fs.readFileSync(path.join(__dirname, '../src/preload/preload.js'), 'utf8')
  const called = [...preload.matchAll(/\binvoke\('([^']+)'/g)].map(m => m[1])
  assert.ok(called.length > 40)
  assert.deepEqual([...registered].sort(), [...new Set(called)].sort())
  db.close()
})
