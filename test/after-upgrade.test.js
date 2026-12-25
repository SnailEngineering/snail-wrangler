const test = require('node:test')
const assert = require('node:assert/strict')
const { scanned, id3, native } = require('./support/scanned')
const { openDrawer } = require('./support/drawer')
const { parseEpisodeName } = require('../src/main/media/tv/episode')

// A library that an earlier version scanned: what it stored is what the first scan of
// this one starts from, and what this one reads otherwise is not to be left as it was.

const rescan = async h => { h.scanId = await h.scan() }
const safe = h => { h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe' }); return h.operations.getApproved(h.scanId).map(item => item.relativePath) }
const setMetadata = (h, rel, more) => h.db.prepare('UPDATE item SET metadata = json_patch(metadata, ?) WHERE rel_path = ?').run(JSON.stringify(more), native(rel))

const show = { showId: '7', showName: 'Alpha Bay', originalName: 'Alpha Bay', showYear: '2020', coverUrl: null, seasons: [1, 2].map(season => ({ season, episodeCount: 30 })) }
const TITLES = { 1: '24 Hours', 5: '1984', 9: 'Tale + 12' }
const seedShow = cache => {
  cache.setBySearch('Alpha Bay', null, { metadata: show, matchScore: 1 })
  for (const season of [1, 2]) cache.setById(`7:s${season}`, { metadata: { episodes: Array.from({ length: 30 }, (_, i) => ({ episode: i + 1, title: TITLES[i + 1] ?? `Tale ${i + 1}` })) } })
}
const episode = (n, title) => `Alpha Bay/Season 01/Alpha Bay - S01E0${n} - ${title}.mkv`

test('upgrade: an episode that was matched as two, or as another season\'s, is matched again', async t => {
  const files = Object.entries(TITLES).map(([n, title]) => episode(n, title))
  const h = await scanned(t, 'tv', files, seedShow)
  assert.deepEqual(h.items().filter(item => item.changed), [])
  setMetadata(h, files[0], { episodes: [1, 24], allChecked: true, slug: 'S01E01-E24' })
  setMetadata(h, files[1], { episodes: [5, 19], allChecked: true })
  setMetadata(h, files[2], { season: 2, episodeId: '7-s2e9' })
  await rescan(h)
  assert.deepEqual(h.items().filter(item => item.changed).map(item => item.proposedRelativePath), [])
  assert.deepEqual(h.items().map(item => [item.metadata.season, item.metadata.episodes]), [[1, [1]], [1, [5]], [1, [9]]])
  // Two that were read as one are two again.
  const pair = await scanned(t, 'tv', ['Alpha Bay/Season 01/S01E01-S01E02.mkv'], seedShow)
  setMetadata(pair, 'Alpha Bay/Season 01/S01E01-S01E02.mkv', { episodes: [1] })
  await rescan(pair)
  assert.deepEqual(pair.items()[0].metadata.episodes, [1, 2])
})

test('upgrade: where nobody can be asked about it, it is not safe, and what was said by hand stands', async t => {
  const files = [episode(1, '24 Hours'), episode(5, '1984')]
  const h = await scanned(t, 'tv', files, seedShow)
  openDrawer(h, files[1]).type({ episode: '6' }).apply()
  setMetadata(h, files[0], { episodes: [1, 24], allChecked: true })
  h.db.prepare('DELETE FROM metadata_cache').run()
  h.db.prepare("UPDATE item SET confidence = 1 WHERE rel_path = ?").run(native(files[0]))
  await rescan(h)
  assert.deepEqual(h.items()[0].metadata.episodes, [1, 24])
  assert.equal(h.items()[1].metadata.episode, 6)
  assert.ok(!safe(h).includes(native(files[0])))
})

test('episode marks: a codec after 1x05 is no episode', () => {
  for (const name of ['1x05 x264', 'Show.1x05.x264-GRP', '1x05 - x265']) assert.deepEqual(parseEpisodeName(`${name}.mkv`).episodes, [5], name)
  for (const name of ['1x05x06', '1x05 x06', '1x05-1x06']) assert.deepEqual(parseEpisodeName(`${name}.mkv`).episodes, [5, 6], name)
})

test('upgrade: a track that was filed from its tags is filed from what they are read as now, and nobody is asked', async t => {
  const song = (n, artist, album, more = {}) => id3({ TPE1: artist, TALB: album, TRCK: `${n}`, TIT2: `Song ${n}`, TYER: '1999', ...more })
  const files = [
    ...[1, 2].map(n => [`Downloads/Lamp/0${n}.mp3`, song(n, 'AC/DC', 'Lamp')]),
    ...['The Examples', 'The Examples feat. Bo', 'The Examples feat. Orla'].map((artist, i) => [`Downloads/Dusk/0${i + 1}.mp3`, song(i + 1, artist, 'Dusk')]),
    ['Unsorted/a.mp3', song(1, 'Ann Singer', 'Tide')], ['Unsorted/b.mp3', song(2, 'Dee Jay', 'Dawn')],
    ['Bo/1999 - Kept/01 - Song 1.mp3', song(1, 'Bo', 'Kept')],
  ]
  const h = await scanned(t, 'music', files, () => {})
  const folders = () => h.items().map(item => (item.proposedRelativePath ?? '').split(native('/')).slice(0, 2).join('/'))
  const wanted = ['Bo/1999 - Kept', ...Array(3).fill('The Examples/1999 - Dusk'), ...Array(2).fill('AC-DC/1999 - Lamp'), 'Ann Singer/1999 - Tide', 'Dee Jay/1999 - Dawn']
  assert.deepEqual(folders(), wanted)
  // As they were stored: under the first of two, and as compilations.
  for (const [under, artist, album] of [['Downloads/Lamp', 'AC', 'Lamp'], ['Downloads/Dusk', 'Various Artists', 'Dusk'], ['Unsorted', 'Various Artists', 'Unsorted']]) {
    h.db.prepare("UPDATE item SET metadata = json_set(metadata, '$.albumArtist', ?, '$.album', ?) WHERE rel_path LIKE ?").run(artist, album, native(`${under}/%`))
  }
  openDrawer(h, 'Unsorted/b.mp3').type({ albumArtist: 'Dee Jay Himself' }).apply()
  await rescan(h)
  assert.deepEqual(folders(), [...wanted.slice(0, -1), 'Dee Jay Himself/1999 - Unsorted'])
  assert.ok(h.items().every(item => !item.lookupError))
  assert.equal(h.items().filter(item => item.metadata.source !== 'tags').length, 0)
})
