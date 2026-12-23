// The real IPC handlers over a temp database and a temp library, with Electron
// stubbed. Every lookup is answered from the cache, so nothing leaves the machine.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

const handlers = new Map()
const save = { to: null }
const realLoad = Module._load
Module._load = function (request, ...rest) {
  return request === 'electron'
    ? {
        ipcMain: { handle: (c, fn) => handlers.set(c, fn) },
        dialog: { showSaveDialog: async () => ({ canceled: false, filePath: save.to }) },
        nativeTheme: {},
      }
    : realLoad.call(this, request, ...rest)
}
const { registerHandlers } = require('../../src/main/ipc')
const { open } = require('../../src/main/db')
const { createDiskWork } = require('../../src/main/disk-work')
const cacheRepo = require('../../src/main/db/repo/cache')
Module._load = realLoad

const temp = name => fs.mkdtempSync(path.join(os.tmpdir(), `sw-${name}-`))
const book = (asin, title) => ({ asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null })

// Books on a shelf, each to be moved under its author. A name with a `/` in it
// is put there instead.
async function shelf(names = ['One [B000000001]', 'Two [B000000002]', 'Three [B000000003]']) {
  const db = open(path.join(temp('shelf-db'), 'a.db'))
  handlers.clear()
  const sent = []
  const win = { isDestroyed: () => false, webContents: { send: (c, d) => { sent.push([c, d]); win.on?.(c, d) } } }
  // The app starting again on the same database.
  const start = ({ work = createDiskWork() } = {}) => {
    handlers.clear()
    return registerHandlers(win, db, { work })
  }
  start()
  const invoke = async (c, ...a) => handlers.get(c)({}, ...a)
  const root = temp('shelf')
  const cache = cacheRepo.forProvider(db, 'audnexus')
  for (const n of names) {
    const [, title, asin] = /([^/]+) \[(\w+)\]$/.exec(n)
    cache.setById(asin, { metadata: book(asin, title) })
    const dir = path.join(root, n.includes('/') ? n : path.join('Books', n))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'a.m4b'), n)
  }
  const { library } = await invoke('libraries:add', { mediaType: 'audiobooks', rootPath: root, name: 'Books' })
  const scan = async () => {
    const { scanId } = await invoke('library:scan', library.id)
    while ((await invoke('scan:current', library.id)).scan.enriching) await new Promise(r => setTimeout(r, 5))
    return scanId
  }
  const items = async (id, filter = 'all') => (await invoke('items:page', id, { filter })).items
  const approveAll = async id => {
    await invoke('items:approve-matching', id, { filter: 'all' })
    return invoke('items:approved', id)
  }
  return { db, invoke, root, library, scan, items, approveAll, win, sent, start, cache, scanId: await scan() }
}

const at = (items, name) => items.find(i => i.folderName.startsWith(name))

module.exports = { shelf, at, temp, save }
