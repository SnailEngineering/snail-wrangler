// A profile and libraries for one test, all in one new temp folder. What the
// providers would say is put in the app's own cache, so there is nothing to ask.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { open } = require('../src/main/db')
const cacheRepo = require('../src/main/db/repo/cache')
const session = require('../src/main/session')

function fixture(t) {
  // The real path: the short names Windows gives its temp folder, and the link
  // macOS keeps there, are not what the app is told by the disk.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'sw-window-'))
  // An app still running when its test fails is stopped before its folder goes.
  const stops = []
  t.after(async () => {
    for (const stop of stops) await stop()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  // One level down: at startup the app looks beside its profile for one from
  // before it was renamed.
  const userData = path.join(dir, 'profile', 'user-data')
  fs.mkdirSync(userData, { recursive: true })

  return {
    dir,
    atEnd: stop => { stops.push(stop) },
    library(name, files) {
      const root = path.join(dir, 'libraries', name)
      fs.mkdirSync(root, { recursive: true })
      for (const file of files) {
        const at = path.join(root, ...file.split('/'))
        fs.mkdirSync(path.dirname(at), { recursive: true })
        // Its own first name, so a file that ends up as another is noticed.
        fs.writeFileSync(at, file)
      }
      return root
    },
    // Before the app is started: the two must not have the database open at once.
    prepare(fill) {
      const db = open(path.join(userData, 'snail-wrangler.db'))
      try {
        fill({ db, cache: provider => cacheRepo.forProvider(db, provider), addLibrary: options => session.addLibrary(db, options) })
      } finally {
        db.close()
      }
    },
  }
}

// Every file in a library and what is in it, the app's own log aside.
function filesIn(root) {
  const found = {}
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const at = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(dir, e.name), at)
      else if (at !== 'moves.log') found[at] = fs.readFileSync(path.join(dir, e.name), 'utf8')
    }
  }
  walk(root, '')
  return found
}

const book = (asin, title, extra = {}) => ({
  asin, title, subtitle: null, authors: ['Ann Author'], narrators: [], seriesName: null, seriesPosition: null, coverUrl: null, ...extra,
})

module.exports = { fixture, filesIn, book }
