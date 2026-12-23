const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { scan } = require('../src/main/scanner')
const { detectItem, filesIn, looksLikeItemFolder } = require('../src/main/media/movies/detect')

// `VIDEO_TS/` and anything else with no extension is a folder.
function fixture(tree) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-discs-'))
  for (const rel of tree) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.extname(rel) ? path.dirname(full) : full, { recursive: true })
    if (path.extname(rel)) fs.writeFileSync(full, 'video')
  }
  return root
}
const walk = tree => scan(fixture(tree), { detectItem, filesIn, options: { foldFlatFiles: true } })
const found = async tree => (await walk(tree)).items.map(i => i.relativePath.split(path.sep).join('/'))

test('movie discs: a film with a folder per disc is one film', async () => {
  const films = {
    'Heat (1995)': ['CD1/heat.avi', 'CD2/heat.avi'],
    'Heat': ['CD1/heat-cd1.avi', 'CD2/heat-cd2.avi', 'heat.nfo', 'Subs/heat.srt'],
    'Heat.1995.DVDRip.XviD-GRP': ['CD1/grp-heat1.avi', 'CD2/grp-heat2.avi', 'Sample/s.avi'],
    'The Shining': ['Disc 1/tsh-a.avi', 'Disc 2/tsh-b.avi'],
    'Ben-Hur (1959)': ['Disc 1/VIDEO_TS/VTS_01_1.VOB', 'Disc 2/VIDEO_TS/VTS_01_1.VOB'],
    'Magnolia (1999)': ['Magnolia CD1/a.avi', 'Magnolia CD2/b.avi'],
    'Giant (1956)': ['Part 1/giant.mkv', 'Part 2/giant.mkv'],
    'Casino (1995)': ['CD1/casino.avi', 'CD2/casino.avi', 'Soundtrack/01.mp3'],
    'Alien (1979)': ['Alien.mkv', 'CD1/alien.avi', 'CD2/alien.avi'],
    'Jaws (1975)': ['CD2/jaws.avi'],
    'Speed': ['CD1/speed.avi', 'CD2/readme.txt'],
    'Sneakers': ['Sneakers CD1/a.avi'],
    'Ronin (1998)': ['CD1/ronin.avi', 'CD1/Covers/disc.jpg', 'CD2/ronin.avi', 'Scans/Covers/front.jpg'],
  }
  for (const [film, files] of Object.entries(films)) {
    assert.deepEqual(await found(files.map(f => `${film}/${f}`)), [film], film)
  }
})

test('movie discs: a shelf with folders called CD1 keeps its films apart', async () => {
  const shelves = [
    [['Action/CD1/Heat.avi', 'Action/CD2/Ronin.avi'], ['Action/CD1', 'Action/CD2']],
    [['Action/CD1/Heat (1995)/h.avi', 'Action/CD2/Ronin (1998)/r.avi'], ['Action/CD1/Heat (1995)', 'Action/CD2/Ronin (1998)']],
    [['Action/CD1/heat.avi', 'Action/CD2/heat.avi', 'Action/Ronin (1998)/r.avi'], ['Action/CD1', 'Action/CD2', 'Action/Ronin (1998)']],
    [['Action/CD1/heat.avi', 'Action/CD2/heat.avi', 'Action/Speed (1994).mkv'], ['Action/CD1', 'Action/CD2', 'Action/Speed (1994).mkv']],
    [['Die Hard Trilogy/Disc 1/VIDEO_TS/a.VOB', 'Die Hard Trilogy/Disc 2/VIDEO_TS/a.VOB'], ['Die Hard Trilogy/Disc 1', 'Die Hard Trilogy/Disc 2']],
    [['Dune/Part 1/dune.mkv', 'Dune/Part 2/dune.mkv'], ['Dune/Part 1', 'Dune/Part 2']],
    [['Action/CD2/Ronin.avi'], ['Action/CD2']],
    [['Heat (1995)/CD1/h.avi', 'Heat (1995)/CD2/h.avi', 'Heat (1995)/More/Old/Speed (1994)/s.avi'],
      ['Heat (1995)/CD1', 'Heat (1995)/CD2', 'Heat (1995)/More/Old/Speed (1994)']],
    [['CD1/heat.avi', 'CD2/heat.avi'], ['CD1', 'CD2']],
    [['Dune/Dune (1984) CD1/dune.avi', 'Dune/Dune (2021) CD1/dune.avi'], ['Dune/Dune (1984) CD1', 'Dune/Dune (2021) CD1']],
    [['Rocky (1976)/rocky.mkv', 'Rocky (1976)/Rocky Part 2/rocky2.mkv'], ['Rocky (1976)/Rocky Part 2', 'Rocky (1976)/rocky.mkv']],
  ]
  for (const [tree, expected] of shelves) assert.deepEqual(await found(tree), expected, tree.join())
})

test('movie discs: the film says how many discs it has, and carries its year', async () => {
  const [item] = (await walk(['Heat (1995)/CD1/heat.avi', 'Heat (1995)/CD2/heat.avi'])).items
  assert.deepEqual([item.kind, item.year, item.multiDisc, item.discCount, item.discRip], [undefined, '1995', true, 2, undefined])
})

test('movie discs: with a disc that cannot be read the film is reported, never offered in halves', async () => {
  const root = fixture(['Heat (1995)/CD1/heat.avi', 'Heat (1995)/CD2/heat.avi'])
  const dir = path.join(root, 'Heat (1995)')
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const readDir = async p => (p.endsWith('CD2') ? null : fs.readdirSync(p, { withFileTypes: true }))
  const verdict = await detectItem({ dir, entries, subdirs: entries, readDir })
  assert.equal(verdict.kind, 'skip')
  assert.match(verdict.reason, /could not be read/)
})

test('movie discs: preflight sees a film kept in discs as a film', () => {
  const entries = names => names.map(name => ({ name, isFile: () => false, isDirectory: () => true }))
  assert.equal(looksLikeItemFolder(entries(['CD1', 'CD2'])), true)
  assert.equal(looksLikeItemFolder(entries(['VIDEO_TS'])), true)
  assert.equal(looksLikeItemFolder(entries(['Heat (1995)', 'Part 1'])), false)
  assert.equal(looksLikeItemFolder(entries(['Heat CD1', 'Heat CD2']), 'Heat'), true)
  assert.equal(looksLikeItemFolder(entries(['Certificate'])), false)
})
