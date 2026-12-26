const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('../src/main/http')
http.rateLimiter = () => async () => {}
const { scanned, id3, native } = require('./support/scanned')
const { withProvider } = require('./support/providers')
const disk = require('../src/main/disk-writes')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
const { createOperations, createEvents } = require('../src/main/operations')

// What is beside the tracks of an album, or the episodes of a show, once they move. TMDB
// is made up here, and music has all it needs in its tags.

const SHOW = { id: 7, name: 'Lantern Bay', first_air_date: '2020-01-01', origin_country: ['US'] }
const tmdb = fn => withProvider((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  const send = body => res.end(JSON.stringify(body))
  if (pathname.includes('/search/')) return send({ results: [SHOW] })
  const season = /\/season\/(\d+)$/.exec(pathname)
  if (!season) return send({ ...SHOW, seasons: [1, 2].map(n => ({ season_number: n, episode_count: 2 })) })
  send({ episodes: [1, 2].map(n => ({ episode_number: n, name: `Tale ${season[1]}-${n}` })) })
}, async () => {
  http.setOffline(false)
  try { await fn() } finally { http.setOffline(true) }
})
const track = (n, more = {}) => id3({ TPE1: 'Ann', TALB: 'Record', TYER: '1980', TIT2: `Song ${n}`, TRCK: `${n}`, ...more })

const treeOf = root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name !== 'moves.log')
  .map(e => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort()

async function library(t, mediaType, files) {
  const h = await scanned(t, mediaType, files, () => {}, { layout: null })
  h.tree = () => treeOf(h.root)
  h.approve = (which = () => true) => {
    for (const item of h.items()) if (item.changed && which(item)) h.operations.approveItem(h.scanId, item.path, true)
    return h.operations.getApproved(h.scanId)
  }
  h.shown = async which => { h.approve(which); return h.operations.planExtras(h.scanId) }
  h.move = async which => {
    const { moves } = await h.shown(which)
    const done = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId), extras: moves })
    assert.deepEqual(done.results.filter(r => r.status !== 'moved'), [])
    return done
  }
  h.undo = async batchId => {
    const results = await h.operations.undoBatch(h.library.id, batchId)
    assert.deepEqual(results.filter(r => r.status !== 'undone'), [])
  }
  return h
}
const music = (t, files) => library(t, 'music', files)
const froms = (h, list) => list.map(one => path.relative(h.root, one.from).split(path.sep).join('/')).sort()

const ALBUM = [['Ann/record/a.mp3', track(1)], ['Ann/record/b.mp3', track(2)]]

test('followers: what is beside an album goes with it, and comes back with it', async t => {
  const h = await music(t, [...ALBUM, 'Ann/record/cover.jpg', 'Ann/record/rip.cue', 'Ann/record/Scans/back.png', 'Ann/record/Thumbs.db'])
  const before = h.tree()
  const { moves, kept } = await h.shown()
  assert.deepEqual([froms(h, moves), kept], [['Ann/record/Scans', 'Ann/record/cover.jpg', 'Ann/record/rip.cue'], []])
  assert.ok(moves.every(one => one.relFrom && one.relTo && !('of' in one)))
  assert.deepEqual(h.tree(), before, 'showing it moves nothing')
  const { batchId, followed } = await h.move()
  assert.deepEqual(followed.map(r => r.status), ['moved', 'moved', 'moved'])
  assert.deepEqual(h.tree(), ['01 - Song 1.mp3', '02 - Song 2.mp3', 'Scans/back.png', 'cover.jpg', 'rip.cue'].map(n => `Ann/1980 - Record/${n}`))
  assert.ok(!fs.existsSync(h.at('Ann/record')), 'and nothing is left of the folder')
  await h.undo(batchId)
  assert.deepEqual(h.tree(), before.filter(p => !p.endsWith('Thumbs.db')))
})

test('followers: nothing goes that was not shown', async t => {
  const h = await music(t, [...ALBUM, 'Ann/record/cover.jpg'])
  const approved = h.approve()
  const { moves } = await h.operations.planExtras(h.scanId)
  fs.writeFileSync(h.at('Ann/record/new.txt'), 'x')
  const { followed } = await h.operations.executeProposals({ scanId: h.scanId, approved, extras: moves })
  assert.deepEqual(froms(h, followed), ['Ann/record/cover.jpg'])
  assert.ok(fs.existsSync(h.at('Ann/record/new.txt')))

  const other = await music(t, [...ALBUM, 'Ann/record/cover.jpg'])
  await other.operations.executeProposals({ scanId: other.scanId, approved: other.approve() })
  assert.ok(fs.existsSync(other.at('Ann/record/cover.jpg')), 'nor where nothing was')
})

test('followers: it stays while anything of the album does, and goes with the last of it', async t => {
  const h = await music(t, [...ALBUM, 'Ann/record/cover.jpg'])
  const first = item => item.folderName === 'a.mp3'
  assert.deepEqual((await h.shown(first)).moves, [])
  await h.move(first)
  assert.ok(fs.existsSync(h.at('Ann/record/cover.jpg')))
  await h.move()
  assert.ok(fs.existsSync(h.at('Ann/1980 - Record/cover.jpg')))
})

test('followers: a track that could not be moved keeps the cover beside it', async t => {
  const h = await music(t, [...ALBUM, 'Ann/record/cover.jpg'])
  const { moves } = await h.shown()
  const { rename } = disk
  t.after(() => { disk.rename = rename })
  disk.rename = (from, to) => { if (from.endsWith('b.mp3')) throw new Error('no'); return rename(from, to) }
  const { results, followed } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId), extras: moves })
  assert.deepEqual(results.map(r => r.status).sort(), ['error', 'moved'])
  assert.deepEqual(followed.map(r => [r.status, r.reason]), [['skipped', 'something it belongs with was not moved']])
  assert.ok(fs.existsSync(h.at('Ann/record/cover.jpg')))
  assert.equal(h.operations.listHistory(h.library.id)[0].counts.planned, 0)
})

test('followers: nothing is put over a file that is there, and of two covers one goes', async t => {
  const h = await music(t, [...ALBUM, 'Ann/record/cover.jpg', 'Ann/1980 - Record/cover.jpg'])
  const { moves, kept } = await h.shown()
  assert.deepEqual([moves, kept.map(one => one.reason)], [[], ['there is a cover.jpg where it would go']])
  await h.move()
  assert.equal(fs.readFileSync(h.at('Ann/1980 - Record/cover.jpg'), 'utf8'), 'Ann/1980 - Record/cover.jpg')

  const discs = await music(t, [1, 2].flatMap(d => [[`Ann/record/CD${d}/a.mp3`, track(1, { TPOS: `${d}/2` })], `Ann/record/CD${d}/cover.jpg`]).concat(['Ann/record/booklet.pdf']))
  const seen = await discs.shown()
  assert.deepEqual([froms(discs, seen.moves), froms(discs, seen.kept)], [['Ann/record/CD1/cover.jpg', 'Ann/record/booklet.pdf'], ['Ann/record/CD2/cover.jpg']])
  await discs.move()
  assert.ok(fs.existsSync(discs.at('Ann/1980 - Record/booklet.pdf')) && fs.existsSync(discs.at('Ann/record/CD2/cover.jpg')))
})

test('followers: what is of an artist goes to the artist, and what is in a dumping ground nowhere', async t => {
  const h = await music(t, [['ann (old)/record/a.mp3', track(1)], 'ann (old)/artist.jpg', 'ann (old)/record/cover.jpg'])
  await h.move()
  assert.deepEqual(h.tree(), ['Ann/1980 - Record/01 - Song 1.mp3', 'Ann/1980 - Record/cover.jpg', 'Ann/artist.jpg'])

  const dump = await music(t, [['Unsorted/a.mp3', track(1)], 'Unsorted/tax return.pdf'])
  assert.deepEqual((await dump.shown()).moves, [])
})

test('followers: a show takes what is its own, and a season what is the season\'s', t => tmdb(async () => {
  const h = await library(t, 'tv', [
    'Lantern Bay/tvshow.nfo', 'Lantern Bay/poster.jpg', 'Lantern Bay/Extras/making of.txt',
    'Lantern Bay/Season 1/S01E01.mkv', 'Lantern Bay/Season 1/S01E02.mkv', 'Lantern Bay/Season 1/poster.jpg', 'Lantern Bay/Season 1/Subs/S01E01/2_English.srt',
    'Lantern Bay/Season 2/S02E01.mkv',
  ])
  const before = h.tree()
  const one = await h.shown(item => /Season 1/.test(item.relativePath))
  assert.deepEqual(froms(h, one.moves), ['Lantern Bay/Season 1/Subs', 'Lantern Bay/Season 1/poster.jpg'], 'the show is still there while a season of it is')
  const { batchId } = await h.move()
  const [root] = [...new Set(h.tree().map(p => p.split('/')[0]))]
  assert.equal(root, 'Lantern Bay (2020)')
  assert.deepEqual(h.tree().filter(p => !p.endsWith('.mkv')), ['Extras/making of.txt', 'Season 01/Subs/S01E01/2_English.srt', 'Season 01/poster.jpg', 'poster.jpg', 'tvshow.nfo'].map(p => `${root}/${p}`))
  assert.ok(!fs.existsSync(h.at('Lantern Bay')))
  await h.undo(batchId)
  assert.deepEqual(h.tree(), before)
}))

test('followers: with no season folders, what is of the show still goes to the show', t => tmdb(async () => {
  const h = await library(t, 'tv', ['Lantern.Bay.S01/Lantern.Bay.S01E01.mkv', 'Lantern.Bay.S01/tvshow.nfo', 'Lantern.Bay.S01/Subs/a.srt'])
  await h.move()
  assert.deepEqual(h.tree().filter(p => !p.endsWith('.mkv')), ['Lantern Bay (2020)/Season 01/Subs/a.srt', 'Lantern Bay (2020)/tvshow.nfo'])
}))

test('followers: a batch or an undo the app died in is settled, and all of it can go home', async t => {
  const { rename, append } = disk
  for (const back of [false, true]) {
    for (const at of [1, 2, 3, 4]) {
      const h = await music(t, [...ALBUM, 'Ann/record/cover.jpg', 'Ann/record/Scans/a.png'])
      const before = h.tree()
      let batchId = null
      if (back) ({ batchId } = await h.move())
      const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-died-')), 'a.db')
      let n = 0
      const dead = () => { throw new Error('gone') }
      disk.rename = (...args) => {
        if (++n < at) return rename(...args)
        if (n === at) h.db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`)
        disk.append = dead
        disk.rename = dead
        return dead()
      }
      try {
        if (back) await h.operations.undoBatch(h.library.id, batchId)
        else await h.operations.executeProposals({ scanId: h.scanId, approved: h.approve(), extras: (await h.operations.planExtras(h.scanId)).moves })
      } catch { /* nobody hears of it */ } finally { Object.assign(disk, { rename, append }) }
      const db = open(copy)
      t.after(() => db.close())
      const next = createOperations({ db, work: createDiskWork(), host: {}, events: createEvents() })
      const batch = next.listHistory(h.library.id).find(b => !b.batchId.startsWith('undo-'))
      assert.ok(!batch.counts.planned, `${back ? 'undo' : 'move'} ${at}`)
      if (batch.undoable) await next.undoBatch(h.library.id, batch.batchId)
      assert.deepEqual(h.tree(), before, `${back ? 'undo' : 'move'} ${at}`)
    }
  }
})

test('followers: a type whose items are folders has none', async t => {
  const h = await scanned(t, 'audiobooks', ['Books/One [B000000001]/a.m4b', 'Books/list.txt'], cache => cache.setById('B000000001', { metadata: { asin: 'B000000001', title: 'One', authors: ['Ann'] } }))
  h.operations.approveItem(h.scanId, h.at('Books/One [B000000001]'), true)
  assert.deepEqual(await h.operations.planExtras(h.scanId), { moves: [], kept: [] })
  await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId), extras: [{ from: h.at('Books/list.txt'), to: h.at('Ann/list.txt') }] })
  assert.ok(fs.existsSync(h.at(native('Books/list.txt'))), 'whoever asks')
})

test('followers: in a sandbox too, and nothing outside it', async t => {
  const h = await music(t, [...ALBUM, 'Ann/record/cover.jpg'])
  const approved = h.approve()
  const before = h.tree()
  await assert.rejects(h.operations.executeProposals({ scanId: h.scanId, approved, extras: () => { throw new Error('outside') } }), /outside/)
  assert.deepEqual(h.tree(), before, 'refusing one moves nothing')
  const { followed } = await h.operations.executeProposals({ scanId: h.scanId, approved, extras: found => found })
  assert.deepEqual(followed.map(r => r.status), ['moved'])
})

test('followers: every dumping ground there is keeps what is in it, whatever leaves last', async t => {
  for (const name of ['Unsorted', 'Unsorted Music', 'Uncategorized', 'Sort me', 'Unknown Album', 'Torrents', 'New Downloads']) {
    const h = await music(t, [[`${name}/a.mp3`, track(1)], `${name}/taxes.pdf`])
    assert.deepEqual((await h.shown()).moves, [], name)
  }
})

test('followers: a shelf with one album on it is not the artist', async t => {
  const h = await music(t, [['Jazz/record/a.mp3', track(1)], 'Jazz/record/cover.jpg', 'Jazz/list.txt', 'Jazz/Unread/album.iso'])
  assert.deepEqual(froms(h, (await h.shown()).moves), ['Jazz/record/cover.jpg'])
})

test('undo: a file that came while it was running is not written over', async t => {
  const h = await music(t, ALBUM)
  const { batchId } = await h.move()
  let late = null
  const off = h.events.on((channel, sent) => {
    if (channel !== 'undo:progress' || late) return
    late = ['Ann/record/a.mp3', 'Ann/record/b.mp3'].map(h.at).find(p => !fs.existsSync(p) && path.basename(p) === 'b.mp3')
    fs.mkdirSync(path.dirname(late), { recursive: true })
    fs.writeFileSync(late, 'somebody else\'s')
  })
  const results = await h.operations.undoBatch(h.library.id, batchId)
  if (typeof off === 'function') off()
  assert.ok(late)
  assert.equal(fs.readFileSync(late, 'utf8'), 'somebody else\'s')
  const kept = results.filter(r => r.status !== 'undone')
  assert.equal(kept.length, 1)
  assert.match(kept[0].reason, /there is a b\.mp3 where it would go/)
  assert.ok(fs.existsSync(kept[0].entry.to), 'and the track is still where it was')
  fs.rmSync(late)
  await h.undo(batchId)
  assert.deepEqual(h.tree(), ['Ann/record/a.mp3', 'Ann/record/b.mp3'])
})
