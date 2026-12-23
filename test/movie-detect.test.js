const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { scan } = require('../src/main/scanner')
const detect = require('../src/main/media/movies/detect')
const { isShelfOfFilms } = require('../src/main/media/movies/shelf')

// Real folders in a temp directory, never a real library. `tree` is a list of
// paths: one ending in a file extension is a file, anything else a folder.
function fixture(tree) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-movies-'))
  for (const rel of tree) {
    const full = path.join(root, rel)
    if (path.extname(rel)) {
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, 'video')
    } else {
      fs.mkdirSync(full, { recursive: true })
    }
  }
  return root
}

const walk = root => scan(root, { detectItem: detect.detectItem, filesIn: detect.filesIn })
const found = result => result.items.map(i => i.relativePath).sort()
const skipped = result => result.skipped.map(s => s.relativePath).sort()

test('movies: a folder holding a video file is a movie', async () => {
  const root = fixture(['Inception (2010)/Inception.mkv', 'The Matrix (1999)/matrix.mp4'])
  assert.deepEqual(found(await walk(root)), ['Inception (2010)', 'The Matrix (1999)'])
})

test('movies: the year and any id in the name come off the folder with it', async () => {
  const root = fixture(['Inception (2010) {imdb-tt1375666}/f.mkv'])
  const [movie] = (await walk(root)).items
  assert.equal(movie.year, '2010')
  assert.equal(movie.imdbId, 'tt1375666')
})

test('movies: a folder with no video in it is not a movie', async () => {
  const root = fixture(['Some Folder/poster.jpg', 'Empty/'])
  const result = await walk(root)
  assert.deepEqual(found(result), [])
  assert.ok(result.skipped.every(s => s.reason === 'no video files'), 'and it says why')
})

// --- extras ---------------------------------------------------------------

test('movies: an extras folder is not a movie of its own', async () => {
  // Without this every featurette becomes an entry and buries the film.
  const root = fixture([
    'Inception (2010)/Inception.mkv',
    'Inception (2010)/Featurettes/making-of.mkv',
    'Inception (2010)/Behind The Scenes/bts.mkv',
    'Inception (2010)/Deleted Scenes/cut.mkv',
  ])
  assert.deepEqual(found(await walk(root)), ['Inception (2010)'])
})

test('movies: an extras folder is skipped by name even with nothing above it', async () => {
  const root = fixture(['Trailers/one.mkv', 'Featurettes/two.mkv'])
  const result = await walk(root)
  assert.deepEqual(found(result), [])
  assert.deepEqual(skipped(result), ['Featurettes', 'Trailers'])
})

test('movies: a sample or a trailer beside the film is not the film', async () => {
  const root = fixture([
    'Some Movie (2019)/some.movie.sample.mkv',
    'Some Movie (2019)/some-movie-trailer.mp4',
  ])
  const result = await walk(root)
  assert.deepEqual(found(result), [], 'a folder holding only a sample is not a movie')
})

test('movies: a sample does not stop the real film being found', async () => {
  const root = fixture([
    'Some Movie (2019)/Some Movie.mkv',
    'Some Movie (2019)/sample.mkv',
  ])
  assert.deepEqual(found(await walk(root)), ['Some Movie (2019)'])
})

// --- ripped discs ---------------------------------------------------------

test('movies: a ripped disc is one movie, not a folder of nothing', async () => {
  const root = fixture(['Casablanca (1942)/VIDEO_TS/VTS_01_1.VOB'])
  const result = await walk(root)
  assert.deepEqual(found(result), ['Casablanca (1942)'])
  assert.equal(result.items[0].discRip, true)
})

// --- shelves --------------------------------------------------------------

test('movies: a shelf of movies is walked through, not treated as one movie', async () => {
  const root = fixture([
    'Action/Die Hard (1988)/dh.mkv',
    'Sci-Fi/Arrival (2016)/arrival.mkv',
  ])
  assert.deepEqual(found(await walk(root)),
    [path.join('Action', 'Die Hard (1988)'), path.join('Sci-Fi', 'Arrival (2016)')])
})

test('movies: a loose film on a shelf never hides the shelf', async () => {
  // A folder with both video files and real subfolders. Calling it one movie
  // would swallow everything under it, so the walk goes on and the loose file
  // is reported instead.
  const root = fixture([
    'Action/Die Hard (1988)/dh.mkv',
    'Action/Speed (1994).mkv',
  ])
  const result = await walk(root)
  assert.deepEqual(found(result), [path.join('Action', 'Die Hard (1988)')])
  assert.ok(
    result.skipped.some(s => s.relativePath === path.join('Action', 'Speed (1994).mkv')),
    'the loose film is reported, not dropped'
  )
})

test('movies: a folder of loose films is a shelf, with or without years in the names', async () => {
  const root = fixture([
    'Action/Heat (1995).mkv', 'Action/Ronin (1998).mkv',
    'Crime/Heat.mkv', 'Crime/Ronin.mkv',
  ])
  const result = await walk(root)
  assert.deepEqual(found(result), [])
  assert.deepEqual(skipped(result), [
    path.join('Action', 'Heat (1995).mkv'), path.join('Action', 'Ronin (1998).mkv'),
    path.join('Crime', 'Heat.mkv'), path.join('Crime', 'Ronin.mkv'),
  ])
  assert.ok(result.skipped.every(s => /loose video file/.test(s.reason)))
})

test('movies: the films on a flat shelf are items once loose films are filed', async () => {
  const root = fixture(['Action/Heat (1995).mkv', 'Action/Heat (1995).srt', 'Action/Ronin (1998).mkv'])
  const { items } = await scan(root, {
    detectItem: detect.detectItem, filesIn: detect.filesIn, options: { foldFlatFiles: true },
  })
  assert.deepEqual(items.map(i => [i.folderName, i.kind, i.sidecars]), [
    ['Heat (1995).mkv', 'file', ['Heat (1995).srt']], ['Ronin (1998).mkv', 'file', []],
  ])
})

test('movies: which folders of video files are shelves', () => {
  const shelf = {
    'Dune': ['Dune (1984).mkv', 'Dune (2021).mkv'],
    'Harry Potter': ['Deathly Hallows Part 1 (2010).mkv', 'Deathly Hallows Part 2 (2011).mkv'],
    'Sharks': ['Jaws 2.mkv', 'Jaws 3.mkv'],
    'Movies (2019)': ['1917 (2019).mkv', 'Joker (2019).mkv'],
    'Die Hard Collection': ['Die Hard.mkv', 'Die Hard 2.mkv'],
    'Downloads': ['Heat.1995.1080p.BluRay.x264-SPARKS.mkv', 'Ronin.mkv'],
  }
  for (const [folder, files] of Object.entries(shelf)) {
    assert.equal(isShelfOfFilms(folder, files), true, folder)
  }
})

test('movies: one film in several files stays one film', () => {
  const film = [
    ['Rips', ['Heat cd1.avi', 'Heat cd2.avi']],
    ['Heat', ['heatcd1.avi', 'heatcd2.avi']],
    ['Kill Bill', ['cd1.avi', 'cd2.avi']],
    ['Rips', ['Heat (1 of 2).avi', 'Heat (2 of 2).avi']],
    ['Rips', ['Heat Side A.mkv', 'Heat Side B.mkv']],
    ['Heat', ['heat1.avi', 'heat2.avi']],
    ['LOTR', ['fotr-a.avi', 'fotr-b.avi']],
    ['Casablanca', ['B1_t00.mkv', 'C2_t01.mkv']],
    ['Heat', ['VTS_01_1.mpg', 'VTS_01_2.mpg']],
    ['Gone with the Wind (1939)', ['GWTW Part One.avi', 'GWTW Part Two.avi']],
    ['Heat (1995)', ['Heat (1995) - 1080p.mkv', 'Heat (1995) - 4K.mkv']],
    ['Heat (1995)', ['heat.mkv', 'Pacino on Heat.mkv']],
    ['Alien (1979)', ['Alien (1979).mkv', 'Aliens (1986).mkv']],
    ['The Matrix', ['matrix.mkv', 'The Matrix Revisited.mkv']],
    ['Blade Runner', ['br.mkv', 'making-of.mkv']],
    ['Casablanca', ['title00.mkv', 'title01.mkv']],
    ['Casablanca', ['VIDEO_TS.VOB', 'VTS_01_1.VOB']],
    ['Some Show', ['Thing S01E01 Pilot.mkv', 'Thing S01E02 Next.mkv']],
    ['Odd {imdb-tt1375666}', ['One (1990).mkv', 'Two (1991).mkv']],
  ]
  for (const [folder, files] of film) {
    assert.equal(isShelfOfFilms(folder, files), false, `${folder}: ${files.join(', ')}`)
  }
})

test('movies: the resource fork macOS leaves beside a film is not a film', async () => {
  const root = fixture(['Heat (1995).mkv', '._Heat (1995).mkv', 'Junk/._Ronin.mkv'])
  const { items } = await scan(root, {
    detectItem: detect.detectItem, filesIn: detect.filesIn, options: { foldFlatFiles: true },
  })
  assert.deepEqual(items.map(i => i.relativePath), ['Heat (1995).mkv'])
})

// --- flat libraries -------------------------------------------------------

test('movies: films loose at the library root are reported, with a reason', async () => {
  // Phase 7 is what can fix these. Reporting them now is the difference
  // between a flat library looking empty and looking like work to do.
  const root = fixture(['Inception (2010).mkv', 'The Matrix (1999).mp4'])
  const result = await walk(root)
  assert.deepEqual(found(result), [])
  assert.deepEqual(skipped(result), ['Inception (2010).mkv', 'The Matrix (1999).mp4'])
  assert.ok(result.skipped.every(s => /loose video file/.test(s.reason)))
})

test('movies: a film inside its own folder is never called loose', async () => {
  const root = fixture(['Inception (2010)/Inception.mkv'])
  assert.deepEqual(skipped(await walk(root)), [])
})

test('movies: a stray that is not video is not reported as a loose film', async () => {
  const root = fixture(['readme.txt', 'poster.jpg', 'Inception (2010)/f.mkv'])
  assert.deepEqual(skipped(await walk(root)), [])
})

// --- preflight's question -------------------------------------------------

test('movies: preflight can ask whether a folder is itself a movie', async () => {
  const root = fixture(['Inception (2010)/Inception.mkv', 'Shelf/Sub/'])
  const entriesOf = rel => fs.readdirSync(path.join(root, rel), { withFileTypes: true })
  assert.equal(detect.looksLikeItemFolder(entriesOf('Inception (2010)')), true)
  assert.equal(detect.looksLikeItemFolder(entriesOf('Shelf')), false)
})

test('movies: a film beside a folder with no film in it is one film', async () => {
  const cases = [
    ['Heat (1995)/heat.mkv', 'Heat (1995)/Soundtrack/Disc 1/01.mp3'],
    ['Heat/heat.mkv', 'Heat/Scans/a.jpg'],
    ['Casablanca (1942)/VIDEO_TS/VTS_01_1.VOB', 'Casablanca (1942)/Scans/a.jpg'],
  ]
  for (const tree of cases) assert.deepEqual(found(await walk(fixture(tree))), [tree[0].split('/')[0]], tree[1])
})

test('movies: a film beside a folder that may hold another is still reported as loose', async () => {
  for (const tree of [
    ['Heat (1995)/heat.mkv', 'Heat (1995)/More/Ronin (1998)/ronin.mkv'],
    ['Action/Speed (1994).mkv', 'Action/Posters/a.jpg'],
  ]) assert.ok(skipped(await walk(fixture(tree))).includes(path.join(...tree[0].split('/'))), tree[0])
})

test('movies: a folder that cannot be read, or is too deep to see into, may hold another film', async () => {
  const root = fixture(['Heat (1995)/heat.mkv', 'Heat (1995)/Deep/a/b/c/d/e.txt'])
  assert.deepEqual(found(await walk(root)), [], 'too deep')

  const dirent = (name, dir) => ({ name, isDirectory: () => dir, isFile: () => !dir })
  const entries = [dirent('heat.mkv', false), dirent('Scans', true)]
  const verdict = await detect.detectItem({
    dir: path.join(root, 'Heat (1995)'), entries, subdirs: [entries[1]], readDir: async () => null,
  })
  assert.equal(verdict.kind, 'recurse')
})
