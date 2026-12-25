const test = require('node:test')
const assert = require('node:assert/strict')
const { scanned } = require('./support/scanned')
const { parseMovieFolder } = require('../src/main/media/movies/folder-name')

// A film's folder is read as it will be read once it has been renamed.

test('film dots: a dotted title with spaces after it is right after one move', async t => {
  const film = (tmdbId, title) => ({ tmdbId, imdbId: null, title, originalTitle: title, year: '1999', directors: [], coverUrl: null, source: 'tmdb' })
  const names = [['Silent.River.Song (1999) 1080p', 'Silent River Song'], ['Quiet.Harbour.Bay (1999) [1080p BluRay x264 AC3]', 'Quiet Harbour Bay'], ['M.I.S.T (1999) 1080p BluRay x264', 'M.I.S.T.'], ['Mr. Fog (1999) 1080p', 'Mr. Fog']]
  const h = await scanned(t, 'movies', names.map(([name]) => `${name}/a.mkv`), cache => names.forEach(([name, title], i) => {
    for (const as of [title, title.replace(/\./g, ' ').trim(), name.split(' (')[0]]) cache.setBySearch(as, '1999', { metadata: film(`${i + 1}`, title), matchScore: 1 })
  }))
  for (const item of h.items()) h.operations.approveItem(h.scanId, item.path, true)
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.deepEqual(results.map(r => r.status), names.map(() => 'moved'))
  h.scanId = await h.scan()
  assert.deepEqual(h.items().filter(item => item.changed).map(item => [item.folderName, item.proposedRelativePath]), [])
})

test('film dots: a title is read the same with what follows the year and without', () => {
  for (const title of ['Silent.River.Song', 'M.I.S.T.', 'Mr. Fog', 'Dr. A. B. Fog', 'Harbour.E', 'Silent River']) {
    const { title: plain } = parseMovieFolder(`${title} (1999)`)
    for (const more of ['1080p', '[1080p BluRay x264 AC3]', 'Extended 1080p WEB']) assert.equal(parseMovieFolder(`${title} (1999) ${more}`).title, plain, `${title} ${more}`)
  }
})
