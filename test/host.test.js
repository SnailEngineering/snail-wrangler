const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')

// What a dialog was asked, and what it will answer.
const asked = []
let answer = null
const dialog = Object.fromEntries(['showOpenDialog', 'showSaveDialog'].map(kind =>
  [kind, async (...args) => { asked.push([kind, ...args]); return answer }]))

const realLoad = Module._load
Module._load = function (request, ...rest) {
  return request === 'electron' ? { dialog, nativeTheme: {} } : realLoad.call(this, request, ...rest)
}
const { createHost } = require('../src/main/host')
Module._load = realLoad

test('host: a folder is the one chosen, or null, with or without a window', async () => {
  const win = {}
  let current = win
  const host = createHost(() => current)
  const options = { properties: ['openDirectory'] }

  answer = { canceled: false, filePaths: ['/somewhere', '/else'] }
  assert.equal(await host.openFolder(), '/somewhere')
  assert.deepEqual(asked.splice(0), [['showOpenDialog', win, options]])

  current = null
  answer = { canceled: true, filePaths: [] }
  assert.equal(await host.openFolder(), null)
  assert.deepEqual(asked.splice(0), [['showOpenDialog', options]])
})

test('host: a file to save to is the path given, or null, with or without a window', async () => {
  const win = {}
  let current = win
  const host = createHost(() => current)
  const options = { defaultPath: 'plan.csv' }

  answer = { canceled: false, filePath: '/somewhere/plan.csv' }
  assert.equal(await host.saveFile(options), '/somewhere/plan.csv')
  assert.deepEqual(asked.splice(0), [['showSaveDialog', win, options]])

  current = null
  answer = { canceled: true, filePath: '/somewhere/plan.csv' }
  assert.equal(await host.saveFile(options), null)
  assert.deepEqual(asked.splice(0), [['showSaveDialog', options]])
  answer = { canceled: false, filePath: '' }
  assert.equal(await host.saveFile(options), null, 'no name is nowhere to save to')
})
