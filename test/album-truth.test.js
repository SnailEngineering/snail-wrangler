const test = require('node:test')
const assert = require('node:assert/strict')
const { scanned, id3, native } = require('./support/scanned')
const { mainArtists } = require('../src/main/media/music/credits')

// Who a record is by, and which record a file is of, where the folder and the tags of
// the files in it do not say the same.

const song = (n, artist, album, more = {}) => id3({ TPE1: artist, ...(album ? { TALB: album } : {}), TRCK: `${n}`, TIT2: `Song ${n}`, TYER: '1999', ...more })
const record = (folder, artists, album, more) => artists.map((artist, i) => [`${folder}/0${i + 1}.mp3`, song(i + 1, artist, album, more)])

const folders = h => [...new Set(h.items().map(item => (item.proposedRelativePath ?? item.relativePath).split(native('/')).slice(0, -1).join('/')))].sort()
const codes = h => [...new Set(h.items().flatMap(item => item.issues.map(i => i.code)))]
const safe = h => {
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe' })
  return h.operations.getApproved(h.scanId)
}

// Moved as proposed, looked at again and put back.
async function goesTo(t, files, expected) {
  const h = await scanned(t, 'music', files, () => {})
  const before = h.items().map(item => item.relativePath).sort()
  assert.deepEqual(folders(h), expected)
  const approved = safe(h)
  assert.equal(approved.length, h.items().filter(item => item.changed).length)
  const { results, batchId } = await h.operations.executeProposals({ scanId: h.scanId, approved })
  assert.ok(results.every(r => r.status === 'moved'), JSON.stringify(results))
  h.scanId = await h.scan()
  assert.deepEqual(h.items().filter(item => item.changed), [])
  assert.deepEqual(folders(h), expected)
  await h.operations.undoBatch(h.library.id, batchId)
  h.scanId = await h.scan()
  assert.deepEqual(h.items().map(item => item.relativePath).sort(), before)
}

test('truth: guests do not make an artist\'s record a compilation', async t => {
  await goesTo(t, record('The Examples/1999 - Lamp', ['The Examples', 'The Examples feat. Dee Jay', 'The Examples ft. Ann Singer', 'The Examples (featuring Bo)'], 'Lamp'), ['The Examples/1999 - Lamp'])
  await goesTo(t, record('Downloads/Lamp', ['The Examples feat. Dee Jay', 'The Examples feat. Ann Singer', 'the examples ft Bo'], 'Lamp'), ['The Examples/1999 - Lamp'])
  await goesTo(t, record('The Examples/1999 - Lamp', ['The Examples', 'The Examples', 'The Examples', 'Dee Jay', 'Bo'], 'Lamp'), ['The Examples/1999 - Lamp'])
})

test('truth: a record filed under its artist and a guest stays there', async t => {
  const h = await scanned(t, 'music', [1, 2].map(n => [`The Examples feat. Bo/1999 - Lamp/0${n} - Song ${n}.mp3`, song(n, n === 1 ? 'The Examples' : 'The Examples feat. Bo', 'Lamp')]), () => {})
  assert.deepEqual(h.items().filter(item => item.changed), [])
})

test('truth: several artists are still a compilation', async t => {
  await goesTo(t, record('Mixed/1999 - Lamp', ['Ann Singer', 'Dee Jay', 'Bo Drummer feat. Ann Singer', 'Orla'], 'Lamp'), ['Various Artists/1999 - Lamp'])
  // One of whom has the folder, and is on no more than half of it.
  await goesTo(t, record('Ann Singer/1999 - Lamp', ['Ann Singer', 'Dee Jay', 'Bo', 'Orla'], 'Lamp'), ['Various Artists/1999 - Lamp'])
  await goesTo(t, record('Mixed/1999 - Lamp', ['Ann Singer', 'Dee Jay feat. Bo', 'Dee Jay'], 'Lamp'), ['Various Artists/1999 - Lamp'])
})

test('truth: whose name begins another\'s', () => {
  for (const [names, main] of [
    [['The Examples', 'The Examples & Dee Jay', 'The Examples, Bo', 'The Examples with Orla'], ['The Examples']],
    [['Lamp', 'Lamp Trio', 'Lamplight'], ['Lamp', 'Lamp Trio', 'Lamplight']],
    [['Little Feat', 'Little Feat feat. Bo'], ['Little Feat']],
    [['Little', 'Little Feat'], ['Little', 'Little Feat']],
    [['The Examples feat. Bo'], ['The Examples feat. Bo']],
  ]) assert.deepEqual(mainArtists(names), main)
})

test('truth: loose tracks of several albums each go to their own', async t => {
  const loose = [['a', 1, 'Ann Singer', 'Lamp'], ['b', 2, 'Dee Jay', 'Dusk'], ['c', 3, 'Bo Drummer', 'Tide'], ['d', 4, 'Ann Singer', 'Lamp']]
  const own = ['Ann Singer/1999 - Lamp', 'Bo Drummer/1999 - Tide', 'Dee Jay/1999 - Dusk']
  for (const folder of ['Unsorted', 'Stuff/Unsorted']) await goesTo(t, loose.map(([name, n, artist, album]) => [`${folder}/${name}.mp3`, song(n, artist, album)]), own)
  await goesTo(t, [['The Examples/a.mp3', song(1, 'The Examples', 'Lamp')], ['The Examples/b.mp3', song(1, 'The Examples', 'Dusk')], ['The Examples/c.mp3', song(2, 'The Examples', 'The Examples')]],
    ['The Examples/1999 - Dusk', 'The Examples/1999 - Lamp', 'The Examples/1999 - The Examples'])
})

test('truth: an album with a stray in it, and one filed by hand, stay together', async t => {
  const files = [
    ['The Examples/1999 - Lamp/01 - Song 1.mp3', song(1, 'The Examples', 'Lamp')],
    ['The Examples/1999 - Lamp/02 - Song 2.mp3', song(2, 'The Examples', 'Dusk')],
    ['The Examples/1999 - Lamp/03 - Song 3.mp3', song(3, 'The Examples')],
    ['The Examples/1999 - Collected/01 - Song 1.mp3', song(1, 'The Examples', 'Lamp')],
    ['The Examples/1999 - Collected/02 - Song 2.mp3', song(2, 'The Examples', 'Dusk')],
    ['Various Artists/1999 - Road Songs/01 - Song 1.mp3', song(1, 'Ann Singer', 'Lamp')],
    ['Various Artists/1999 - Road Songs/02 - Song 2.mp3', song(2, 'Dee Jay', 'Dusk')],
    ['Various Artists/1999 - Road Songs/03 - Song 3.mp3', song(3, 'Bo', 'Tide')],
  ]
  const h = await scanned(t, 'music', files, () => {})
  assert.deepEqual(h.items().filter(item => item.changed).map(item => item.relativePath), [])
})

test('truth: a folder its owner made of tracks from several albums is not taken apart', async t => {
  const from = (folder, tracks, named = i => `0${i + 1} - Song ${i + 1}`) => tracks.map(([artist, album, n, more], i) => [`${folder}/${named(i)}.mp3`, song(n ?? i + 1, artist, album, { TIT2: `Song ${i + 1}`, ...more })])
  for (const [files, doubt = false] of [
    // One album, with its name written in two ways.
    [from('The Examples/Side', [['The Examples', 'Dark Side of the Lamp'], ['The Examples', 'The Dark Side of the Lamp'], ['The Examples', 'Dark Side Of The Lamp!']], i => `song ${'abc'[i]}`)],
    // A selection, numbered as its owner has it, and one that keeps the numbers of the albums.
    [from('Ann Singer/My Best Of', [['Ann Singer', 'Lamp'], ['Ann Singer', 'Dusk'], ['Ann Singer', 'Tide']])],
    [from('Ann Singer/My Best Of', [['Ann Singer', 'Lamp', 7], ['Ann Singer', 'Dusk', 3], ['Ann Singer', 'Tide', 9]]), true],
    [from('P!nk/Collected', [['Pink', 'Lamp'], ['Pink', 'Dusk']])],
    // Two discs with a title each.
    [from('The Examples/Lamps', [['The Examples', 'Day', 1, { TPOS: '1/2' }], ['The Examples', 'Night', 1, { TPOS: '2/2' }]], i => `${i + 1}-01 - Song ${i + 1}`)],
  ]) {
    const h = await scanned(t, 'music', files, () => {})
    const [folder] = files[0][0].split('/').slice(1)
    assert.ok(folders(h).every(to => to.endsWith(folder) || to.endsWith('Dark Side of the Lamp')), folders(h).join())
    assert.equal(folders(h).length, 1, folders(h).join())
    assert.equal(codes(h).includes('album_in_doubt'), doubt, files[0][0])
    if (doubt) assert.deepEqual(safe(h), [])
  }
  const trip = await scanned(t, 'music', from('Road Trip', [['Ann Singer', 'Lamp'], ['Dee Jay', 'Dusk'], ['Bo', 'Tide'], ['Orla', 'Dawn']]), () => {})
  assert.deepEqual(folders(trip), ['Various Artists/1999 - Road Trip'])
})

test('truth: a folder that may be an album or not stays whole, and is for a person', async t => {
  const h = await scanned(t, 'music', [['x', 4, 'Ann Singer', 'Lamp'], ['y', 9, 'Dee Jay', 'Dusk'], ['z', 2, 'Bo', 'Tide']].map(([name, n, artist, album]) => [`Oddments of Mine/${name}.mp3`, song(n, artist, album)]), () => {})
  assert.deepEqual(folders(h), ['Various Artists/1999 - Oddments of Mine'])
  assert.ok(codes(h).includes('album_in_doubt'))
  assert.deepEqual(safe(h), [])
  // One name in two spellings is one, in a folder that is taken apart as well.
  await goesTo(t, [['a', 1, 'The Examples', 'Dark Lamp'], ['b', 2, 'The Examples', 'The Dark Lamp'], ['c', 3, 'Bo', 'Tide']].map(([name, n, artist, album]) => [`Downloads/${name}.mp3`, song(n, artist, album)]),
    ['Bo/1999 - Tide', 'The Examples/1999 - Dark Lamp'])
})

test('truth: the discs of a set are one record, whatever each is called', async t => {
  await goesTo(t, ['Day', 'Night'].flatMap((name, i) => record(`The Examples/Unsorted/CD${i + 1}`, ['The Examples', 'The Examples'], name)), ['The Examples/1999 - Unsorted'])
})

test('truth: a slash in an artist\'s name is not a list of two', async t => {
  await goesTo(t, record('Downloads/Lamp', ['AC/DC', 'AC/DC'], 'Lamp'), ['AC-DC/1999 - Lamp'])
  await goesTo(t, record('Love-Hate/Lamp', ['Love/Hate', 'Love/Hate'], 'Lamp'), ['Love-Hate/1999 - Lamp'])
  await goesTo(t, record('Downloads/Lamp', ['Love/Hate', 'Love/Hate'], 'Lamp', { TPE2: 'Love/Hate' }), ['Love-Hate/1999 - Lamp'])
})

test('truth: a list of several is still a list, and one that may be either is for a person', async t => {
  await goesTo(t, record('Ann Singer/Lamp', ['Ann Singer/Dee Jay', 'Ann Singer/Dee Jay'], 'Lamp'), ['Ann Singer/1999 - Lamp'])
  await goesTo(t, record('Downloads/Lamp', ['Ann Singer', 'Ann Singer/Dee Jay', 'Ann Singer/Bo'], 'Lamp'), ['Ann Singer/1999 - Lamp'])
  // With what no name has between them, it is a list and nothing else.
  await goesTo(t, record('Downloads/Lamp', ['Love\0Hate', 'Love\0Hate'], 'Lamp'), ['Love/1999 - Lamp'])
  const h = await scanned(t, 'music', record('Downloads/Lamp', ['Love/Hate', 'Love/Hate'], 'Lamp'), () => {})
  assert.deepEqual(folders(h), ['Love/1999 - Lamp'])
  assert.ok(codes(h).includes('artist_in_doubt'))
  for (const mode of ['safe', 'fixable']) {
    h.operations.approveMatching(h.scanId, { filter: 'all', mode })
    assert.deepEqual(h.operations.getApproved(h.scanId), [])
  }
})

test('truth: a record called "Vol. 1" is no disc, unless its tags say it is one of a record', async t => {
  await goesTo(t, ['Vol. 1', 'Vol. 2', 'Volume 4'].flatMap(name => record(`The Examples/${name}`, ['The Examples', 'The Examples'], name)),
    ['The Examples/1999 - Vol. 1', 'The Examples/1999 - Vol. 2', 'The Examples/1999 - Volume 4'])
  await goesTo(t, [1, 2].flatMap(n => record(`The Examples/Lamps/Volume ${n}`, ['The Examples', 'The Examples'], `Lamps, Vol. ${n}`)),
    ['The Examples/1999 - Lamps, Vol. 1', 'The Examples/1999 - Lamps, Vol. 2'])
  await goesTo(t, [1, 2].flatMap(n => record(`The Examples/Lamp/Volume ${n}`, ['The Examples', 'The Examples'], 'Lamp', { TPOS: `${n}/2` })), ['The Examples/1999 - Lamp'])
  await goesTo(t, [1, 2].flatMap(n => record(`The Examples/Lamp/CD${n}`, ['The Examples', 'The Examples'], 'Lamp')), ['The Examples/1999 - Lamp'])
})

test('truth: a release id is not believed over an album and an artist that are another\'s', async t => {
  const id = '00000000-0000-4000-8000-000000000001'
  const release = {
    releaseId: id, releaseGroupId: null, album: 'Dusk', albumArtist: 'Dee Jay', year: '1999', edition: null, coverUrl: null, discTotal: 1, trackTotal: 2,
    discs: [{ disc: 1, tracks: [1, 2].map(track => ({ track, title: `Tale ${track}`, artist: 'Dee Jay' })) }],
  }
  const of = async (artist, album, more = {}) => {
    const h = await scanned(t, 'music', [1, 2].map(n => [`Ann Singer/Lamp/0${n}.mp3`, id3({ TPE1: artist, TPE2: artist, TALB: album, TRCK: `${n}`, TXXX: `MusicBrainz Album Id\0${id}`, ...more })]),
      cache => cache.setById(id, { metadata: release, matchScore: 1 }))
    assert.deepEqual(folders(h), ['Dee Jay/1999 - Dusk'])
    return safe(h).length
  }
  assert.equal(await of('Ann Singer', 'Lamp'), 0)
  assert.equal(await of('Dee Jay', 'Dusk'), 2)
  assert.equal(await of('Dee Jay', 'Dusk (Deluxe Edition)'), 2)
})
