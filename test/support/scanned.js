const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createOperations, createEvents } = require('../../src/main/operations')
const { open } = require('../../src/main/db')
const { createDiskWork } = require('../../src/main/disk-work')
const { setOffline } = require('../../src/main/http')
const mediaTypes = require('../../src/main/media')
const cacheRepo = require('../../src/main/db/repo/cache')

// A library of made-up files, scanned and matched as the app does it. Whatever a
// provider would say is put in the cache by `seed`, and nothing is asked of one.
setOffline(true)

const temp = name => fs.mkdtempSync(path.join(os.tmpdir(), `sw-same-${name}-`))
const native = rel => rel.split('/').join(path.sep)

//
// Television is laid out with no year unless `layout` says otherwise, null being what a
// new library has: most tests are of something else, on shows filed without one.
async function scanned(t, mediaType, files, seed, { layout = mediaType === 'tv' ? 'simple' : null } = {}) {
  const db = open(path.join(temp('db'), 'a.db'))
  t.after(() => { if (db.isOpen) db.close() })
  const events = createEvents()
  const operations = createOperations({ db, work: createDiskWork(), host: {}, events })
  seed(cacheRepo.forProvider(db, mediaTypes.get(mediaType).provider))
  const root = temp(mediaType)
  for (const file of files) {
    const [rel, contents] = Array.isArray(file) ? file : [file, file]
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), contents)
  }
  const { library } = operations.addLibrary({ mediaType, rootPath: root, name: 'Shelf', options: mediaType === 'movies' || mediaType === 'tv' ? { tmdbApiKey: 'none' } : {} })
  if (layout) operations.updateLibrary(library.id, { layout })
  const scan = async () => {
    const done = new Promise(resolve => events.on((channel, sent) => { if (channel === 'metadata:done') resolve(sent.scanId) }))
    await operations.scanLibrary(library.id)
    return done
  }
  const h = { db, operations, events, root, library, scan, scanId: await scan() }
  h.at = rel => path.join(root, native(rel))
  h.items = () => operations.getPage(h.scanId, { filter: 'all', limit: 100000 }).items
  h.item = rel => h.items().find(item => item.relativePath === native(rel))
  return h
}

// An ID3v2.3 header, in Latin-1, or UTF-16 for what that cannot hold.
function id3(frames) {
  const frame = (id, text) => {
    const wide = /[^\0-\xff]/.test(text)
    const value = wide ? Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(text, 'utf16le')]) : Buffer.concat([Buffer.from([0]), Buffer.from(text, 'latin1')])
    const head = Buffer.alloc(10)
    head.write(id, 'latin1')
    head.writeUInt32BE(value.length, 4)
    return Buffer.concat([head, value])
  }
  const body = Buffer.concat(Object.entries(frames).map(([id, text]) => frame(id, text)))
  const size = [21, 14, 7, 0].map(shift => (body.length >> shift) & 0x7f)
  const audio = Buffer.alloc(4096)
  audio.set([0xff, 0xfb, 0x90])
  return Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, ...size]), body, audio])
}

module.exports = { scanned, id3, native }
