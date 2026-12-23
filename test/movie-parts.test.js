const test = require('node:test')
const assert = require('node:assert/strict')

const { filesIn } = require('../src/main/media/movies/detect')
const { parseMovieFolder } = require('../src/main/media/movies/folder-name')
const { fileMoves, partSuffixFor } = require('../src/shared/sidecars.mjs')

const entriesOf = names => names.map(name => ({ name, isFile: () => true, isDirectory: () => false }))
const file = (...names) => filesIn({ entries: entriesOf(names), options: { foldFlatFiles: true } })
const items = found => found.filter(f => f.kind === 'item').map(f => [f.name, f.fields.sidecars])
const reasons = found => found.filter(f => f.kind === 'skip').map(f => [f.name, f.reason])

test('movie parts: the parts of one film are one item, whichever way they are numbered', () => {
  const sets = [
    ['Heat (1995) cd1.avi', 'Heat (1995) cd2.avi'],
    ['Heat (1995) - Disc 1.mkv', 'Heat (1995) - Disc 2.mkv', 'Heat (1995) - Disc 3.mkv'],
    ['Heat (1 of 2).avi', 'Heat (2 of 2).avi'],
    ['Gone with the Wind (1939) part1.avi', 'Gone with the Wind (1939) part2.avi'],
    ['heat.1995.dvdrip.xvid.cd1-grp.avi', 'heat.1995.dvdrip.xvid.cd2-grp.avi'],
    ['Heat.cd1.DVD5.iso', 'Heat.cd2.DVD5.iso'],
    ['Heat (1995) CD1.avi', 'heat (1995)-cd2.avi'],
    ['Heat.1995.cd1.avi', 'Heat 1995 cd2.avi'],
    ['Heat (1995) cd1.avi', 'Heat [1995] - cd2.avi'],
  ]
  for (const [first, ...rest] of sets) {
    const found = file(...rest, first)
    assert.deepEqual(items(found), [[first, rest]], first)
    assert.deepEqual(reasons(found), [], first)
  }
})

test('movie parts: an incomplete set is reported, never offered', () => {
  for (const names of [
    ['Heat (1995) cd2.avi'],
    ['Heat (1995) cd1.avi', 'Heat (1995) cd3.avi'],
    ['Heat (1 of 3).avi', 'Heat (2 of 3).avi'],
    ['Heat (1995) cd1.avi', 'Heat (1995) cd1.mkv', 'Heat (1995) cd2.avi'],
  ]) {
    const found = file(...names)
    assert.deepEqual(items(found), [], names.join())
    assert.deepEqual(reasons(found).map(([n]) => n), names)
    assert.ok(reasons(found).every(([, why]) => /other parts/.test(why)), names.join())
  }
})

test('movie parts: more parts than Plex reads as one film are left alone', () => {
  const names = Array.from({ length: 9 }, (_, i) => `Heat (1995) cd${i + 1}.avi`)
  assert.deepEqual(items(file(...names)), [])
  assert.equal(items(file(...names.slice(0, 8))).length, 1)
})

test('movie parts: names that could be one film or several are reported, not guessed at', () => {
  for (const names of [
    ['Dune Part 1.mkv', 'Dune Part 2.mkv'], ['Che Part One (2008).mkv', 'Che Part Two (2008).mkv'],
    ['heat1.avi', 'heat2.avi'], ['fotr-a.avi', 'fotr-b.avi'], ['Heat Side A.mkv', 'Heat Side B.mkv'],
    ['heatcd1.avi', 'heatcd2.avi'],
  ]) {
    const found = file(...names)
    assert.deepEqual(items(found), [], names.join())
    assert.ok(reasons(found).length === 2 && reasons(found).every(([, why]) => /do not say which/.test(why)), names.join())
  }
})

test('movie parts: films that only look like parts are still films', () => {
  const names = [
    'ABCD 2 (2015).mkv', 'Alien 3.mkv', 'Deathly Hallows Part 1 (2010).mkv', 'Deathly Hallows Part 2 (2011).mkv',
    'Dune Part Two (2024).mkv', 'Heat.1995.DVD9.mkv', 'Jaws 2.mkv', 'Jaws 3.mkv', 'Mac.mkv', 'Mad.mkv', 'Ronin (1998).mkv',
  ]
  assert.deepEqual(items(file(...names)), names.map(n => [n, []]))
})

test('movie parts: two rips of different disc sizes are two films, not a broken set', () => {
  const names = ['Heat.1995.DVD5.mkv', 'Heat.1995.DVD9.mkv']
  assert.deepEqual(items(file(...names)), names.map(n => [n, []]))
})

test('movie parts: the film\'s own companions are found however each part spells its name', () => {
  assert.deepEqual(items(file('Heat (1995) cd1.avi', 'heat (1995) cd2.avi', 'heat (1995).nfo')), [
    ['Heat (1995) cd1.avi', ['heat (1995) cd2.avi', 'heat (1995).nfo']],
  ])
  assert.equal(renames('Heat (1995) cd1.avi', 'H/Heat (1995) - cd1.avi', ['heat (1995) cd2.avi', 'heat (1995).nfo'])['heat (1995).nfo'],
    'H/Heat (1995).nfo')
})

test('movie parts: every part brings its own companions, and the film brings its own', () => {
  const found = file(
    'Heat (1995) cd1.avi', 'Heat (1995) cd1.en.srt', 'Heat (1995) cd2.avi', 'Heat (1995) cd2.pt.srt',
    'Heat (1995).nfo', 'Heat (1995)-poster.jpg', 'Heat (1995) cd10.txt', 'Heather (2000).mkv', 'Heather (2000).srt',
  )
  assert.deepEqual(items(found), [
    ['Heat (1995) cd1.avi', [
      'Heat (1995) cd1.en.srt', 'Heat (1995) cd10.txt', 'Heat (1995) cd2.avi', 'Heat (1995) cd2.pt.srt',
      'Heat (1995)-poster.jpg', 'Heat (1995).nfo',
    ]],
    ['Heather (2000).mkv', ['Heather (2000).srt']],
  ])
})

test('movie parts: a scene name with its marker in the middle keeps the film\'s own companions', () => {
  assert.deepEqual(items(file('heat.1995.cd1-grp.avi', 'heat.1995.cd2-grp.avi', 'heat.1995-grp.nfo')), [
    ['heat.1995.cd1-grp.avi', ['heat.1995-grp.nfo', 'heat.1995.cd2-grp.avi']],
  ])
})

test('movie parts: a whole copy beside the parts keeps its own companions', () => {
  assert.deepEqual(items(file('Heat (1995).mkv', 'Heat (1995).nfo', 'Heat (1995) cd1.avi', 'Heat (1995) cd2.avi')), [
    ['Heat (1995).mkv', ['Heat (1995).nfo']], ['Heat (1995) cd1.avi', ['Heat (1995) cd2.avi']],
  ])
})

test('movie parts: with loose films left alone, every part is reported as loose', () => {
  const found = filesIn({ entries: entriesOf(['Heat (1995) cd1.avi', 'Heat (1995) cd2.avi']) })
  assert.ok(found.length === 2 && found.every(f => f.kind === 'skip' && /loose video file/.test(f.reason)))
})

test('movie parts: which disc a file is, is not part of the title', () => {
  assert.equal(parseMovieFolder('Heat cd1.avi').title, 'Heat')
  assert.equal(parseMovieFolder('Heat (1 of 2).avi').title, 'Heat')
  assert.equal(parseMovieFolder('Dune Part 1.mkv').title, 'Dune Part 1')
  assert.equal(parseMovieFolder('CD1 Heat.avi').title, 'CD1 Heat', 'nothing before the marker: it is left')
  assert.equal(parseMovieFolder('Disc 1.iso').title, 'Disc 1')
  assert.equal(parseMovieFolder('Slipped Disc 2').title, 'Slipped Disc 2', 'a folder keeps its whole name')
})

const renames = (from, to, sidecars) => Object.fromEntries(fileMoves({ from, to, sidecars }).map(m => [m.from, m.to]))

test('sidecars: the parts of a film keep their own numbers', () => {
  assert.deepEqual(renames('heat.1995.cd1-grp.avi', 'Heat (1995)/Heat (1995) - cd1.avi', [
    'heat.1995.cd1-grp.srt', 'heat.1995.cd2-grp.mkv', 'heat.1995.cd2-grp.en.srt', 'heat.1995-grp.nfo', 'other.srt',
  ]), {
    'heat.1995.cd1-grp.avi': 'Heat (1995)/Heat (1995) - cd1.avi',
    'heat.1995.cd1-grp.srt': 'Heat (1995)/Heat (1995) - cd1.srt',
    'heat.1995.cd2-grp.mkv': 'Heat (1995)/Heat (1995) - cd2.mkv',
    'heat.1995.cd2-grp.en.srt': 'Heat (1995)/Heat (1995) - cd2.en.srt',
    'heat.1995-grp.nfo': 'Heat (1995)/Heat (1995).nfo',
  })
})

test('sidecars: a name with a part in it and no other part beside it moves as it always did', () => {
  assert.deepEqual(renames('Show/S01E01 Story Part 1.mkv', 'Show/Show - S01E01 - Story Part 1.mkv', ['S01E01 Story Part 1.srt']), {
    'Show/S01E01 Story Part 1.mkv': 'Show/Show - S01E01 - Story Part 1.mkv',
    'Show/S01E01 Story Part 1.srt': 'Show/Show - S01E01 - Story Part 1.srt',
  })
})

test('sidecars: only another video makes a primary one part of several', () => {
  assert.equal(partSuffixFor('Heat (1995) cd1.avi', ['Heat (1995) cd2.srt']), '')
  assert.equal(partSuffixFor('Heat (1995) cd1.avi', ['Heat (1995) cd2.avi']), ' - cd1')
})
