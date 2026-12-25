const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createOperations, createEvents } = require('../src/main/operations')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
const { imageSize } = require('../src/main/image-size')
const { verdict, isCover } = require('../src/main/media/music/art')
const { setOffline } = require('../src/main/http')

setOffline(true)

const temp = name => fs.mkdtempSync(path.join(os.tmpdir(), `sw-art-${name}-`))

// The first bytes of a picture that says it is this large.
function png(side, height = side) {
  const b = Buffer.alloc(33)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(side, 16)
  b.writeUInt32BE(height, 20)
  return b
}
// With a thumbnail of its own in front, as a camera or Photoshop leaves one.
function jpeg(side) {
  const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 9, 0, 9, 1, 0, 0, 0])
  const app = Buffer.concat([Buffer.from([0xff, 0xe1, 0, thumb.length + 2]), thumb])
  const frame = Buffer.from([0xff, 0xff, 0xc2, 0, 11, 8, side >> 8, side & 255, side >> 8, side & 255, 1, 0, 0, 0, 0xff, 0xd9])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app, frame])
}
// A track with these pictures inside.
function track(...pictures) {
  const frames = pictures.map(data => {
    const body = Buffer.concat([Buffer.from([0]), Buffer.from('image/png\0', 'latin1'), Buffer.from([3, 0]), data])
    const head = Buffer.alloc(10)
    head.write('APIC', 'latin1')
    head.writeUInt32BE(body.length, 4)
    return Buffer.concat([head, body])
  })
  const body = Buffer.concat(frames)
  const size = [21, 14, 7, 0].map(shift => (body.length >> shift) & 0x7f)
  const audio = Buffer.alloc(4096)
  audio.set([0xff, 0xfb, 0x90])
  return Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, ...size]), body, audio])
}

function setup(t, files, mediaType = 'music') {
  const db = open(path.join(temp('db'), 'a.db'))
  t.after(() => { if (db.isOpen) db.close() })
  const events = createEvents()
  const work = createDiskWork()
  const operations = createOperations({ db, work, host: {}, events })
  const root = temp('root')
  for (const [rel, contents] of Object.entries(files)) {
    const at = path.join(root, ...rel.split('/'))
    fs.mkdirSync(path.dirname(at), { recursive: true })
    fs.writeFileSync(at, contents)
  }
  const { library } = operations.addLibrary({ mediaType, rootPath: root, name: 'Shelf', options: {} })
  const report = async () => {
    const done = new Promise(resolve => events.on(channel => { if (channel === 'art:done') resolve() }))
    operations.startArtReport(library.id)
    await done
    return operations.getArtReport(library.id)
  }
  return { operations, events, work, root, id: library.id, report }
}

test('art: how large a picture is, from its first bytes', () => {
  assert.deepEqual(imageSize(png(600, 500)), { width: 600, height: 500 })
  assert.deepEqual(imageSize(jpeg(1400)), { width: 1400, height: 1400 }, 'and not its thumbnail')
  const gif = Buffer.from('GIF89a\x2c\x01\xc8\x00', 'latin1')
  assert.deepEqual(imageSize(gif), { width: 300, height: 200 })
  const webp = Buffer.alloc(30)
  webp.write('RIFF', 0, 'latin1'); webp.write('WEBPVP8X', 8, 'latin1'); webp.writeUIntLE(799, 24, 3); webp.writeUIntLE(599, 27, 3)
  assert.deepEqual(imageSize(webp), { width: 800, height: 600 })
  for (const not of [Buffer.alloc(0), Buffer.from('hello there'), png(600).subarray(0, 18), jpeg(900).subarray(0, 25), png(0)]) assert.equal(imageSize(not), null)
})

test('art: which images are a cover, and which may be anything', () => {
  for (const name of ['cover.jpg', 'Folder.JPG', 'front.png', 'AlbumArtSmall.jpg', 'AlbumArt_{1B0-22}_Large.jpg']) assert.ok(isCover(name), name)
  for (const name of ['back.jpg', 'booklet-01.jpg', 'cover.txt', '._cover.jpg', 'Front Row.jpg', 'cd.png']) assert.ok(!isCover(name), name)
})

test('art: an image is only called redundant beside good art in every track', () => {
  const of = facts => verdict({ inside: null, some: null, file: null, hasFile: false, unsure: false, ...facts })
  assert.equal(of({ inside: 600, some: 600, file: 200, hasFile: true }), 'redundant')
  assert.equal(of({ some: 600, file: 200, hasFile: true }), 'partial')
  assert.equal(of({ inside: 300, some: 300, file: 200, hasFile: true }), 'poor')
  assert.equal(of({ some: 600, file: 200, hasFile: true, unsure: true }), 'unknown')
  // A cover that could not be measured might be the better one.
  assert.equal(of({ inside: 600, some: 600, hasFile: true, unsure: true }), 'good')
  assert.equal(of({ file: 500, hasFile: true }), 'good')
  assert.equal(of({}), 'none')
})

test('art: the report says what each album has, and changes nothing', async t => {
  const good = png(1000)
  const small = png(200)
  const files = {
    'A/Redundant/1.mp3': track(good), 'A/Redundant/2.mp3': track(small, good), 'A/Redundant/folder.jpg': jpeg(200),
    'A/Partial/1.mp3': track(good), 'A/Partial/2.mp3': track(), 'A/Partial/cover.jpg': jpeg(200),
    'A/Poor/1.mp3': track(), 'A/Poor/Thumb.jpg': jpeg(100), 'A/Poor/Folder.jpg': jpeg(100),
    'A/None/1.mp3': track(), 'A/None/back.jpg': jpeg(2000),
    'A/File/1.mp3': track(), 'A/File/cover.png': png(500),
    'A/Broken/1.mp3': track(), 'A/Broken/cover.jpg': 'not a picture',
    // One album in two folders, with its cover above them.
    'A/Discs/CD1/1.mp3': track(good), 'A/Discs/CD2/1.mp3': track(good), 'A/Discs/cover.jpg': jpeg(150),
  }
  const h = setup(t, files)
  const { report, running, error } = await h.report()
  assert.deepEqual([running, error], [false, null])
  const got = Object.fromEntries(report.albums.map(a => [path.basename(a.folder), a]))
  assert.deepEqual(Object.fromEntries(Object.entries(got).map(([name, a]) => [name, a.group])), {
    Broken: 'unknown', Discs: 'redundant', File: 'good', None: 'none', Partial: 'partial', Poor: 'poor', Redundant: 'redundant',
  })
  assert.deepEqual([got.Redundant.inside, got.Redundant.file, got.Partial.withArt, got.Partial.tracks, got.None.others, got.Discs.tracks], [1000, 200, 1, 2, 1, 2])
  for (const [rel, contents] of Object.entries(files)) assert.ok(fs.readFileSync(path.join(h.root, ...rel.split('/'))).equals(Buffer.from(contents)), rel)
  assert.equal(fs.readdirSync(h.root, { recursive: true }).length, Object.keys(files).length + 10, 'and nothing is new')
})

test('art: it can be stopped, started again, and is not started twice', async t => {
  const h = setup(t, Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`A/B/${i}.mp3`, track()])))
  let ends = 0
  h.events.on(channel => { if (channel === 'art:done') ends++ })
  assert.equal(h.operations.startArtReport(h.id).running, true)
  h.operations.stopArtReport(h.id)
  assert.deepEqual([h.operations.getArtReport(h.id).running, h.operations.getArtReport(h.id).report], [false, null])
  h.operations.startArtReport(h.id)
  const { report } = await h.report()
  assert.equal(report.albums[0].tracks, 60)
  assert.equal(ends, 1, 'the one that was replaced says nothing')
})

test('art: only of music, only while nothing moves, and a missing library is said', async t => {
  const books = setup(t, {}, 'audiobooks')
  assert.throws(() => books.operations.startArtReport(books.id), /no artwork report/)
  assert.deepEqual(books.operations.getMediaTypes().filter(type => type.reportsArt).map(type => type.id), ['music'])

  const h = setup(t, { 'A/B/1.mp3': track() })
  let finish
  const moving = h.work.run({ libraryId: h.id, libraryName: 'Shelf', kind: 'move' }, () => new Promise(resolve => { finish = resolve }))
  assert.throws(() => h.operations.startArtReport(h.id), /still being changed/)
  finish()
  await moving
  fs.rmSync(h.root, { recursive: true })
  const { error, report } = await h.report()
  assert.match(error, /could not be read/)
  assert.equal(report, null)
})
