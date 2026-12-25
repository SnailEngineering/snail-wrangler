const test = require('node:test')
const assert = require('node:assert/strict')
const { scanned, native, id3 } = require('./support/scanned')
const { similarity, sharesPrefix, scoreCandidate, sameTitle } = require('../src/main/match')

// Titles that are in no Latin letters, or hardly any: two of them are not the same for
// that, in a folder's name or in a score.

const to = item => item.proposedRelativePath
const codes = item => item.issues.map(issue => issue.code)

test('alphabets: whether two names are one', () => {
  for (const [a, b] of [['Сталь', 'Туман'], ['さくら', 'さくらんぼ'], ['は', 'ば'], ['Сталь 2', 'Туман 2'], ['Май', 'Маи'], ['Øde', 'de'], ['!!!', '+-+'], ['Сталь', '']]) {
    assert.equal(sameTitle(a, b), false, `${a} | ${b}`)
  }
  for (const [a, b] of [
    ['Сталь', 'СТАЛЬ'], ['Ёлка', 'елка'], ['が', 'か\u3099'], ['Άνεμος', 'ΑΝΕΜΟΣ'.replace('Σ', 'ς')], ['한글', '한글'.normalize('NFD')], ['Café: Noir!', 'cafe noir'],
    ['Lego™ Tale', 'Lego Tale'], ['Donʼt', "Don't"], ['Don´t', "Don't"], ['I ❤️ It', 'I ❤ It'], ['!!!', '!!!'], ['?', '…'], ['Ａｂｃ', 'abc'],
  ]) assert.equal(sameTitle(a, b), true, `${a} | ${b}`)
})

test('alphabets: a number they share does not make two titles alike, and a Latin score is what it was', () => {
  assert.ok(similarity('Сталь 24', 'Туман 24') < 0.5)
  assert.equal(similarity('Сталь 24', 'сталь 24'), 1)
  assert.equal(sharesPrefix('Сталь 201024', 'Туман 201024'), false)
  assert.ok(scoreCandidate({ title: 'Сталь 24', author: 'Ann Author' }, { title: 'Туман 24', authors: ['Ann Author'] }) < 0.5)
  for (const [a, b, score] of [['Blåhøj', 'Blahoj', 2 / 3], ['Lantern Bay', 'Lantern Bays', 18 / 19], ['Straße', 'Strase', 2 / 3]]) assert.ok(Math.abs(similarity(a, b) - score) < 0.001, `${a} ${similarity(a, b)}`)
})

test('alphabets: a film whose folder is another\'s is not filed correctly, and its own title in either language is', async t => {
  const film = (tmdbId, title, originalTitle) => ({ tmdbId, imdbId: null, title, originalTitle, year: '2001', directors: [], coverUrl: null, source: 'tmdb' })
  const h = await scanned(t, 'movies', ['Туман (2001)/a.mkv', 'Сталь (2001)/a.mkv', 'さくら (2001)/a.mkv'], cache => {
    cache.setBySearch('Туман', '2001', { metadata: film('1', 'Сталь', 'Сталь'), matchScore: 0.9 })
    cache.setBySearch('Сталь', '2001', { metadata: film('2', 'Steel', 'Сталь'), matchScore: 0.9 })
    cache.setBySearch('さくら', '2001', { metadata: film('3', 'さくら', 'さくら'), matchScore: 0.9 })
  })
  assert.deepEqual(h.items().filter(item => item.changed).map(item => [item.folderName, to(item), codes(item)]), [['Туман (2001)', 'Сталь (2001)', ['wrong_title']]])
  // Only its wording, as far as anybody can tell, which the tab says is never bulk-selected.
  assert.equal(h.operations.getCounts(h.scanId).title_differs, 1)
  for (const mode of ['safe', 'fixable']) {
    assert.equal(h.operations.getActionCounts(h.scanId, { filter: 'all' })[mode], 0)
    h.operations.approveMatching(h.scanId, { filter: 'title_differs', mode })
    assert.equal(h.operations.getApproved(h.scanId).length, 0)
  }
  h.operations.approveItem(h.scanId, h.item('Туман (2001)').path, true)
  assert.equal(h.operations.getApproved(h.scanId).length, 1)
})

test('alphabets: an episode by another title, and a show by another name', async t => {
  const h = await scanned(t, 'tv', ['Сталь/Season 01/Сталь - S01E01 - Туман.mkv', 'Сталь/Season 01/Сталь - S01E02 - ДОЖДЬ.mkv', 'Гроза/Season 01/Гроза - S01E01 - Река.mkv'], cache => {
    for (const [name, showId, showName] of [['Сталь', '1', 'Сталь'], ['Гроза', '2', 'Река']]) {
      cache.setBySearch(name, null, { metadata: { showId, showName, originalName: showName, showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 2 }] }, matchScore: 1 })
      cache.setById(`${showId}:s1`, { metadata: { episodes: [{ episode: 1, title: 'Река' }, { episode: 2, title: 'Дождь' }] } })
    }
  })
  assert.deepEqual(h.items().filter(item => item.changed).map(to).sort(), ['Река/Season 01/Река - S01E01 - Река.mkv', 'Сталь/Season 01/Сталь - S01E01 - Река.mkv'].map(native))
  assert.ok(codes(h.item('Гроза/Season 01/Гроза - S01E01 - Река.mkv')).includes('wrong_show'))
})

test('alphabets: a track named for another, under another artist', async t => {
  const tagged = (title, track) => id3({ TPE1: 'Река', TALB: 'Туман', TIT2: title, TRCK: track, TYER: '1999' })
  const h = await scanned(t, 'music', [['Река/1999 - Туман/01 - Дождь.mp3', tagged('Гроза', '1')], ['Река/1999 - Туман/02 - СНЕГ.mp3', tagged('Снег', '2')], ['Озеро/1999 - Туман/03 - Лес.mp3', tagged('Лес', '3')]], () => {})
  assert.deepEqual(h.items().filter(item => item.changed).map(to).sort(), ['Река/1999 - Туман/01 - Гроза.mp3', 'Река/1999 - Туман/03 - Лес.mp3'].map(native))
  assert.ok(codes(h.item('Озеро/1999 - Туман/03 - Лес.mp3')).includes('wrong_artist'))
})

test('alphabets: discs of two films in one folder are not one film', async t => {
  const h = await scanned(t, 'movies', ['Боевики/Сталь CD1/a.avi', 'Боевики/Туман CD1/a.avi', 'Сталь (2001)/Сталь CD1/a.avi', 'Сталь (2001)/Сталь CD2/a.avi', 'Steel (2002)/Сталь CD1/a.avi', 'Steel (2002)/Сталь CD2/a.avi'], () => {})
  assert.deepEqual(h.items().map(item => item.relativePath).sort(), ['Steel (2002)', 'Боевики/Сталь CD1', 'Боевики/Туман CD1', 'Сталь (2001)'].map(native).sort())
})

test('alphabets: a name beside its own in other letters is still that name', async t => {
  for (const [a, b, same] of [
    ['Lantern 灯笼', 'Lantern', true], ['灯笼 Lantern', 'lantern', true], ['Up 向上', 'Up', true], ['Lantern 2 灯笼', 'Lantern 2', true], ['Туман / Fög', 'Fog', true], ['灯笼 Lantern', 'Lantern 灯笼', true], ['Lantern Туман', 'Lantern Туман 灯笼', true],
    ['Lantern 2 灯笼', 'Lantern', false], ['Harbour 灯笼', 'Lantern', false], ['灯笼 2', 'Lantern 2', false], ['Сталь 24', 'Туман 24', false], ['Lantern Сталь', 'Lantern Туман', false],
  ]) {
    assert.equal(sameTitle(a, b), same, `${a} | ${b}`)
    assert.equal(sameTitle(b, a), same, `${b} | ${a}`)
  }
  assert.equal(similarity('Up 向上', 'Up'), 1)
  assert.equal(sharesPrefix('Lantern Bay 灯笼', 'Lantern Bay Nights'), true)
  assert.ok(similarity('Сталь 24', 'Туман 24') < 0.5)

  const film = (tmdbId, title) => ({ tmdbId, imdbId: null, title, originalTitle: title, year: '1991', directors: [], coverUrl: null, source: 'tmdb' })
  const h = await scanned(t, 'movies', ['Lantern 灯笼 (1991)/a.mkv', '向上.Harbour.1991.1080p.BluRay.x264-GRP/a.mkv', '灯笼 (1991)/Lantern CD1/a.avi', '灯笼 (1991)/Lantern CD2/a.avi', 'Harbour 灯笼 (1992)/Harbour CD1/a.avi', 'Harbour 灯笼 (1992)/Harbour CD2/a.avi'], cache => {
    cache.setBySearch('Lantern 灯笼', '1991', { metadata: film('1', 'Lantern'), matchScore: 0.95 })
    cache.setBySearch('向上 Harbour', '1991', { metadata: film('2', 'Harbour'), matchScore: 0.95 })
  })
  assert.equal(h.item('Lantern 灯笼 (1991)').changed, false)
  const release = h.item('向上.Harbour.1991.1080p.BluRay.x264-GRP')
  assert.deepEqual([to(release), h.operations.getActionCounts(h.scanId, { filter: 'all' }).safe], ['向上 Harbour (1991)', 1])
  assert.ok(h.item('Harbour 灯笼 (1992)'), 'and its discs are one film')
})

test('alphabets: nor is an episode, a show, a track or an artist renamed for the other half of its name', async t => {
  const tv = await scanned(t, 'tv', ['Harbour 港口/Season 01/Harbour - S01E01 - Lantern 灯笼.mkv', 'Harbour 港口/Season 1/Harbour.S01E02.Fog.雾.1080p.WEB.x264-GRP.mkv'], cache => {
    cache.setBySearch('Harbour 港口', null, { metadata: { showId: '1', showName: 'Harbour', originalName: '港口', showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 2 }] }, matchScore: 1 })
    cache.setById('1:s1', { metadata: { episodes: [{ episode: 1, title: 'Lantern' }, { episode: 2, title: 'Fog' }] } })
  })
  assert.deepEqual(tv.items().map(to).sort(), ['Harbour/Season 01/Harbour - S01E01 - Lantern 灯笼.mkv', 'Harbour/Season 01/Harbour - S01E02 - Fog 雾.mkv'].map(native))
  assert.ok(tv.items().every(item => !codes(item).includes('wrong_show')))

  const tagged = (title, track) => id3({ TPE1: 'Reeds', TALB: 'Mist', TIT2: title, TRCK: track, TYER: '1999' })
  const music = await scanned(t, 'music', [['Reeds/1999 - Mist/01 - Rain 雨.mp3', tagged('Rain', '1')], ['Reeds 苇/1999 - Mist/02 - Snow.mp3', tagged('Snow', '2')]], () => {})
  assert.equal(music.item('Reeds/1999 - Mist/01 - Rain 雨.mp3').changed, false)
  assert.ok(!music.item('Reeds 苇/1999 - Mist/02 - Snow.mp3').issues.some(issue => issue.label.startsWith('Artist folder should be')))
})
