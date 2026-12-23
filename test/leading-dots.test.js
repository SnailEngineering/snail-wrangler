const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const mediaTypes = require('../src/main/media')
const { render } = require('../src/main/templates')
const { sanitizeSegment } = require('../src/main/paths')
const { parseAlbumFolder } = require('../src/main/media/music/folder-name')

const root = path.resolve('/lib')
function proposed(id, rel, metadata) {
  const type = mediaTypes.get(id)
  const relativePath = path.join(...rel.split('/'))
  const folderName = path.basename(relativePath)
  const item = {
    path: path.join(root, relativePath), relativePath, segments: relativePath.split(path.sep), folderName,
    kind: type.capabilities.moves, ...type.fieldsFromName(folderName),
  }
  return type.propose(item, metadata, root, { matchScore: 1 }).proposedRelativePath.split(path.sep).join('/')
}
const title = '...And Justice for All'
const book = { asin: 'B003EZYDBO', title, authors: ['A'], seriesName: 'S', seriesPosition: '2' }
const film = { tmdbId: '1', title, originalTitle: title, year: '1979' }
const episode = { showName: 'Show', season: 1, episode: 3, episodes: [3], title }
const track = { albumArtist: 'M', album: title, year: '1988', disc: 1, discTotal: 1, track: 2, title, source: 'tags' }

test('dots: a title that does not open the name keeps its own, for every type', () => {
  for (const [id, rel, metadata] of [
    ['audiobooks', 'A/S/02 - ...And Justice for All [B003EZYDBO]', book],
    ['tv', 'Show/Season 01/Show - S01E03 - ...And Justice for All.mkv', episode],
    ['music', 'M/1988 - ...And Justice for All/02 - ...And Justice for All.flac', track],
  ]) assert.equal(proposed(id, rel, metadata), rel, id)
})

test('dots: a file or book already named without them is not renamed for them', () => {
  for (const [id, rel, metadata] of [
    ['audiobooks', 'A/S/02 - And Justice for All [B003EZYDBO]', book],
    ['tv', 'Show/Season 01/Show - S01E03 - And Justice for All.mkv', episode],
    ['music', 'M/1988 - ...And Justice for All/02 - And Justice for All.flac', track],
    ['movies', 'And Justice for All (1979)', film],
  ]) assert.equal(proposed(id, rel, metadata), rel, id)
})

test('dots: no name the app gives starts with one', () => {
  assert.equal(proposed('movies', '...And Justice for All (1979)', film), 'And Justice for All (1979)')
  assert.deepEqual(render('{a}/{b?}/{c - }{a}', { a: '. .hack', b: '...' }), ['hack', 'hack'])
  assert.throws(() => render('{a}', { a: '...' }), /without a name/)
  for (const s of ['.', '..', '. . .', '...']) assert.equal(sanitizeSegment(s), '')
})

test('dots: an album folder read for its name keeps them', () => {
  assert.equal(parseAlbumFolder('1988 - ...And Justice for All').album, title)
  assert.equal(parseAlbumFolder('1969 ... - Abbey Road').album, 'Abbey Road')
})

test('dots: a film is told its dots are the trouble only when they are all of it', () => {
  const type = mediaTypes.get('movies')
  const label = folderName => {
    const item = { path: path.join(root, folderName), relativePath: folderName, segments: [folderName], folderName, kind: 'folder', ...type.fieldsFromName(folderName) }
    const { diff } = type.propose(item, film, root, { matchScore: 1 })
    return type.computeIssues(item, film, diff).find(i => i.code === 'release_noise')?.label
  }
  assert.match(label('...And Justice for All (1979)'), /starts with dots/)
  assert.match(label('...And.Justice.for.All.1979.1080p.BluRay'), /Release junk/)
})
