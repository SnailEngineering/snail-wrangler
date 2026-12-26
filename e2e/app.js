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
    const out = pathsOf(args).find(p => typeof p !== 'number' && !inside(p, dir) && !(madeForSockets.has(path.resolve(String(p))) || madeForSockets.has(path.dirname(path.resolve(String(p))))))
    if (out !== undefined) {
      problem(`fs.${name} outside the test folder: ${out}`)
      throw new Error(`e2e: ${out} is outside the test folder`)
    }
    return real(...args)
  }
}
// But for the folder a socket is put in when its own path would be too long: one that
// is made here, straight in the temp folder.
const madeForSockets = new Set()
// And the one that this test's own profile says a run before this was using. One that was
// killed left it there, and the app clears it away.
try {
  const { socket } = JSON.parse(fs.readFileSync(path.join(userData, 'agent-access.json'), 'utf8'))
  const left = path.dirname(socket)
  if (path.dirname(left) === os.tmpdir() && /^snail-wrangler-\w{6}$/.test(path.basename(left))) madeForSockets.add(left)
} catch { /* there was none */ }
const mkdtemp = fs.mkdtempSync
fs.mkdtempSync = (prefix, ...rest) => {
  const made = mkdtemp(prefix, ...rest)
  if (prefix === path.join(os.tmpdir(), 'snail-wrangler-')) madeForSockets.add(path.resolve(made))
  return made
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

// Holds up every walk while a test looks at the window.
const fsp = require('node:fs/promises')
const readdir = fsp.readdir
let walksHeld = null
let letWalksGo = () => {}
fsp.readdir = async (dir, ...rest) => {
  if (walksHeld && inside(dir, libraries)) await walksHeld
  return readdir(dir, ...rest)
}

// --- the network ----------------------------------------------------------

net.Socket.prototype.connect = function (...args) {
  const [to] = Array.isArray(args[0]) ? args[0] : args
  problem(`the main process tried to connect to ${to?.host ?? to?.path ?? to}`)
  throw new Error('e2e: no network')
}
// What a test says a provider has at an address is answered with here, and is all that is.
const https = require('node:https')
const { PassThrough } = require('node:stream')
const provided = new Map()
const get = https.get
https.get = (url, options, onResponse) => {
  const { href } = new URL(url)
  if (!provided.has(href)) return get(url, options, onResponse)
  const answer = Object.assign(new PassThrough(), { statusCode: 200, headers: {} })
  setImmediate(() => { onResponse(answer); answer.end(JSON.stringify(provided.get(href))) })
  return Object.assign(new PassThrough(), { setTimeout() {} })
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
    const { send } = this.webContents
    this.webContents.send = (channel, ...sent) => {
      const tellIt = () => send.call(this.webContents, channel, ...sent)
      if (muted.has(channel)) muted.get(channel).push(tellIt)
      else tellIt()
    }
    this.webContents.on('console-message', e => { if (e.level === 'error') problem(`the window's console: ${e.message}`) })
    this.webContents.on('preload-error', (_, file, err) => problem(`the preload script: ${err?.stack ?? err}`))
    this.webContents.on('did-fail-load', (_, code, text, url) => problem(`${url} did not load: ${text}`))
    this.webContents.on('render-process-gone', (_, { reason }) => problem(`the window's process went: ${reason}`))
    this.webContents.once('did-finish-load', () => tell({ ready: true }))
    // Only a Mac draws a window that is hidden. Undrawn, the page is told of no scrolling,
    // and of where the mouse went only once it is pressed.
    if (process.platform !== 'darwin') this.showInactive()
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

// What the window asks for on one channel can be held up, after it has been answered, and
// let go of in any order. What it is told on one can be kept from it, and told it later.
const held = new Map()
const muted = new Map()
const { handle } = electron.ipcMain
electron.ipcMain.handle = (channel, answer) => handle.call(electron.ipcMain, channel, async (...args) => {
  const value = await answer(...args)
  if (held.has(channel)) await new Promise(resolve => held.get(channel).push(resolve))
  return value
})

let copied = null
const seen = {
  BrowserWindow: Hidden,
  dialog,
  // The real one keeps its key in the user's keychain.
  safeStorage: { isEncryptionAvailable: () => false },
  // The user's own has something of theirs on it.
  clipboard: { writeText: text => { copied = text } },
  shell: { openExternal: async url => problem(`tried to open ${url}`) },
}
const wrapped = new Proxy(electron, { get: (target, key) => seen[key] ?? target[key] })
const load = Module._load
Module._load = function (request, ...rest) {
  return request === 'electron' ? wrapped : load.call(this, request, ...rest)
}

// --- what a test can ask for ----------------------------------------------

const methods = {
  // What the menu item with that name does.
  menu: label => {
    const item = electron.Menu.getApplicationMenu().items.flatMap(m => m.submenu?.items ?? []).find(i => i.label === label)
    if (!item) throw new Error(`there is no ${label} in the menu`)
    item.click()
  },
  run: code => electron.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(code, true),
  copied: () => copied,
  // The mouse as it is, which unlike a click by script is over whatever is there. `type` is
  // mouseMove, mouseDown or mouseUp.
  mouse: (type, x, y, clickCount) => electron.BrowserWindow.getAllWindows()[0].webContents.sendInputEvent({ type, x, y, button: 'left', clickCount }),
  // The keyboard as it is, which presses the button that has the focus.
  key: keyCode => {
    const { webContents } = electron.BrowserWindow.getAllWindows()[0]
    webContents.sendInputEvent({ type: 'keyDown', keyCode })
    if (keyCode.length === 1 || keyCode === 'Enter') webContents.sendInputEvent({ type: 'char', keyCode })
    webContents.sendInputEvent({ type: 'keyUp', keyCode })
  },
  size: (width, height) => electron.BrowserWindow.getAllWindows()[0].setContentSize(width, height),
  holdWalks: on => {
    letWalksGo()
    walksHeld = on ? new Promise(resolve => { letWalksGo = resolve }) : null
  },
  holdAnswers: channel => { held.set(channel, []) },
  answersHeld: channel => held.get(channel).length,
  // The nth of those held, or all of them and any still to come.
  letAnswerGo: (channel, n) => {
    if (n != null) return held.get(channel)[n]()
    for (const go of held.get(channel)) go()
    held.delete(channel)
  },
  mute: (channel, on) => {
    const kept = muted.get(channel) ?? []
    if (on) return void muted.set(channel, kept)
    muted.delete(channel)
    for (const tellIt of kept) tellIt()
  },
  provide: (address, body) => { provided.set(new URL(address).href, body) },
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
