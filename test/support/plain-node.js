// Run by operations.test.js in a process of its own: a library added, scanned,
// moved and put back, where asking for Electron is an error. Says what it saw,
// as JSON, on its last line.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const https = require('node:https')
const Module = require('node:module')

const realLoad = Module._load
Module._load = function (request, ...rest) {
  if (/^electron(\/|$)/.test(request)) throw new Error('an operation asked for Electron')
  return realLoad.call(this, request, ...rest)
}
// Every lookup is in the cache. Counted as well as refused: an error thrown in a
// lookup is reported on its item, and would go unnoticed here.
let asked = 0
https.get = () => { asked++; throw new Error('an operation asked the network') }

const { createOperations, createEvents } = require('../../src/main/operations')
const { open } = require('../../src/main/db')
const { createDiskWork } = require('../../src/main/disk-work')
const cacheRepo = require('../../src/main/db/repo/cache')

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-plain-'))
  const db = open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-plain-db-')), 'a.db'))
  // Every file, by path, with what is in it.
  const files = () => Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && e.name !== 'moves.log')
    .map(e => path.join(e.parentPath, e.name))
    .map(p => [path.relative(root, p).split(path.sep).join('/'), fs.readFileSync(p, 'utf8')]))

  const cache = cacheRepo.forProvider(db, 'audnexus')
  for (const [asin, title] of [['B000000001', 'One'], ['B000000002', 'Two']]) {
    cache.setById(asin, { metadata: { asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null } })
    fs.mkdirSync(path.join(root, 'Books', `${title} [${asin}]`), { recursive: true })
    fs.writeFileSync(path.join(root, 'Books', `${title} [${asin}]`, 'a.m4b'), title)
  }

  const events = createEvents()
  const heard = new Set()
  const lookedUp = new Promise(resolve => events.on((channel, data) => {
    heard.add(channel)
    if (channel === 'metadata:done') resolve(data)
  }))
  const operations = createOperations({ db, work: createDiskWork(), host: {}, events })
  const saw = { before: files(), states: [] }

  await operations.checkAllInterrupted()
  const { library } = operations.addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Books' })
  const look = () => saw.states.push(operations.scanState(library.id))
  look()
  const scan = operations.scanLibrary(library.id)
  look()
  const { scanId } = await scan
  look()
  saw.error = (await lookedUp).error ?? null
  look()

  operations.approveMatching(scanId, { filter: 'all' })
  const { results, batchId } = await operations.executeProposals({ scanId, approved: operations.getApproved(scanId) })
  saw.moved = results.map(r => r.status)
  saw.after = files()
  saw.history = operations.listHistory(library.id).map(b => b.counts.moved)
  saw.undone = (await operations.undoBatch(library.id, batchId)).map(r => r.status)
  saw.restored = files()
  db.close()

  saw.asked = asked
  saw.heard = [...heard].sort()
  saw.loaded = Object.keys(require.cache)
  console.log(JSON.stringify(saw))
}

main().catch(err => { console.error(err); process.exitCode = 1 })
