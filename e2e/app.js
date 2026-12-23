// The real app, started by the end-to-end tests: src/main/index.js with a
// throwaway profile, no way to reach the network, and nothing on screen. The
// tests are in app.e2e.js and talk to this over the IPC channel in driver.js.
//
// Everything that keeps a test run away from the user's own things is here, so
// that nothing in src/ has to know it is being tested.
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const electron = require('electron')

const { app } = electron
const { dir, quitAt = [] } = JSON.parse(process.env.SW_E2E ?? '{}')

// Started by hand, or with a folder that is not a test's own, it does nothing.
const temp = fs.realpathSync.native(os.tmpdir())
if (!process.send || !dir || path.dirname(dir) !== temp || !path.basename(dir).startsWith('sw-window-')) {
  console.error('e2e/app.js is started by `npm run e2e`')
  process.exit(1)
}

const tell = message => { if (process.connected) process.send(message) }
// Anything reported fails the test it happened in.
const problem = text => tell({ problem: text })
process.on('uncaughtException', err => problem(`uncaught in the main process: ${err?.stack ?? err}`))
process.on('unhandledRejection', err => problem(`unhandled in the main process: ${err?.stack ?? err}`))
// The test process has gone, however it went.
process.on('disconnect', () => app.exit(1))

// --- the profile ----------------------------------------------------------

const userData = path.join(dir, 'profile', 'user-data')
app.setPath('userData', userData)
app.setPath('sessionData', userData)
// Loads the built renderer from dist/, as the packaged app does.
Object.defineProperty(app, 'isPackaged', { get: () => true })
// Chromium keeps a key in the login keychain unless told not to.
app.commandLine.appendSwitch('use-mock-keychain')
app.commandLine.appendSwitch('password-store', 'basic')
app.dock?.hide()

// --- the disk -------------------------------------------------------------

// Nothing outside the test's folder can be written, moved or removed.
const inside = (p, root) => {
  const rel = path.relative(root, path.resolve(String(p)))
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}
function fence(name, pathsOf) {
  const real = fs[name]
  fs[name] = (...args) => {
    const out = pathsOf(args).find(p => typeof p !== 'number' && !inside(p, dir))
    if (out !== undefined) {
      problem(`fs.${name} outside the test folder: ${out}`)
      throw new Error(`e2e: ${out} is outside the test folder`)
    }
    return real(...args)
  }
}
for (const name of ['appendFileSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'writeFileSync']) fence(name, args => [args[0]])
for (const name of ['copyFileSync']) fence(name, args => [args[1]])
fence('renameSync', args => args.slice(0, 2))
fence('openSync', args => (['r', 0].includes(args[1] ?? 'r') ? [] : [args[0]]))

// Quits as the nth item of a library is moved, which no test could time from
// outside.
const libraries = path.join(dir, 'libraries')
const rename = fs.renameSync
let renames = 0
fs.renameSync = (from, to) => {
  rename(from, to)
  if (inside(from, libraries) && quitAt.includes(++renames)) setImmediate(() => app.quit())
}

// --- the network ----------------------------------------------------------

net.Socket.prototype.connect = function (...args) {
  const [to] = Array.isArray(args[0]) ? args[0] : args
  problem(`the main process tried to connect to ${to?.host ?? to?.path ?? to}`)
  throw new Error('e2e: no network')
}
// Asked for before index.js asks, so it is in place before there is a window.
app.whenReady().then(() => {
  electron.session.defaultSession.webRequest.onBeforeRequest(({ url }, callback) => {
    const local = /^(file|data|blob|devtools):/.test(url)
    if (!local) problem(`the window asked for ${url}`)
    callback({ cancel: !local })
  })
})

// --- what the app sees of Electron ----------------------------------------

// Electron looks at the class's name, so it has to be this one.
const Hidden = class BrowserWindow extends electron.BrowserWindow {
  constructor(options) {
    super({ ...options, show: false, webPreferences: { ...options.webPreferences, backgroundThrottling: false } })
    this.webContents.on('console-message', e => { if (e.level === 'error') problem(`the window's console: ${e.message}`) })
    this.webContents.on('preload-error', (_, file, err) => problem(`the preload script: ${err?.stack ?? err}`))
    this.webContents.on('did-fail-load', (_, code, text, url) => problem(`${url} did not load: ${text}`))
    this.webContents.on('render-process-gone', (_, { reason }) => problem(`the window's process went: ${reason}`))
    this.webContents.once('did-finish-load', () => tell({ ready: true }))
  }
  show() {}
  focus() {}
}

// Every dialog is answered by the test. One it did not expect is a problem, and
// is dismissed.
const answers = { showMessageBox: [], showOpenDialog: [], showSaveDialog: [] }
const dismissed = {
  showMessageBox: options => ({ response: options.cancelId ?? 0 }),
  showOpenDialog: () => ({ canceled: true, filePaths: [] }),
  showSaveDialog: () => ({ canceled: true }),
}
const dialog = { showErrorBox: (title, text) => problem(`${title}: ${text}`) }
for (const kind of Object.keys(answers)) {
  dialog[kind] = async (...args) => {
    const options = args.at(-1)
    tell({ dialog: { kind, message: options.message, buttons: options.buttons } })
    if (answers[kind].length > 0) return answers[kind].shift()
    problem(`a dialog nobody expected: ${kind} ${options.message ?? ''}`)
    return dismissed[kind](options)
  }
}

const seen = {
  BrowserWindow: Hidden,
  dialog,
  // The real one keeps its key in the user's keychain.
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openExternal: async url => problem(`tried to open ${url}`) },
}
const wrapped = new Proxy(electron, { get: (target, key) => seen[key] ?? target[key] })
const load = Module._load
Module._load = function (request, ...rest) {
  return request === 'electron' ? wrapped : load.call(this, request, ...rest)
}

// --- what a test can ask for ----------------------------------------------

const methods = {
  run: code => electron.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(code, true),
  answer: (kind, value) => { answers[kind].push(value) },
  quit: () => { setImmediate(() => app.quit()) },
}
process.on('message', async ({ id, method, args }) => {
  try {
    tell({ id, value: await methods[method](...args) })
  } catch (err) {
    tell({ id, error: String(err?.message ?? err) })
  }
})

require('../src/main/index.js')
