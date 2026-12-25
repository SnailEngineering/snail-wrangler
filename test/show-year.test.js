const test = require('node:test')
const assert = require('node:assert/strict')
const { scanned, native } = require('./support/scanned')

// The year is on a show's folder, and nowhere below it, unless a library says otherwise.

const show = (showId, showName, showYear) => ({ showId, showName, originalName: showName, showYear, coverUrl: null, seasons: [{ season: 1, episodeCount: 1 }] })
const shelf = (t, folders, shows, options = { layout: null }) => scanned(t, 'tv', folders.map(folder => `${folder}/${folder.split('/')[0].replace(/ \(.*/, '')} - S01E01 - Pilot.mkv`), cache => {
  for (const [id, name, year] of shows) {
    const metadata = show(id, name, year)
    for (const said of [null, '1999', '2005', '2010']) cache.setBySearch(name, said, { metadata, matchScore: 1 })
    for (const folder of folders) if (folder.startsWith(`${name} (`)) cache.setBySearch(folder.split('/')[0], null, { metadata, matchScore: 1 })
    cache.setById(`${id}:s1`, { metadata: { episodes: [{ episode: 1, title: 'Pilot', airDate: null }] } })
  }
}, options)
const seen = h => h.items().map(item => [item.proposedRelativePath ?? null, item.issues.map(issue => issue.label)])

test('show year: a folder without it is given it, and the season and the episode are not', async t => {
  const h = await shelf(t, ['Dusk/Season 01', 'Rain (US)/Season 01'], [['1', 'Dusk', '2010'], ['2', 'Rain', '2011']])
  assert.deepEqual(seen(h), [
    [native('Dusk (2010)/Season 01/Dusk - S01E01 - Pilot.mkv'), ['Show folder should be "Dusk (2010)"']],
    [native('Rain (2011)/Season 01/Rain - S01E01 - Pilot.mkv'), ['Show folder should be "Rain (2011)"']],
  ])
})

test('show year: a folder that has it is right as it is', async t => {
  const h = await shelf(t, ['Lamp (2005)/Season 01'], [['1', 'Lamp', '2005']])
  const [item] = h.items()
  assert.deepEqual([item.relativePath, item.diff.changed, item.issues], [native('Lamp (2005)/Season 01/Lamp - S01E01 - Pilot.mkv'), false, []])
  assert.equal(h.operations.getCounts(h.scanId).attention ?? 0, 0)
})

test('show year: the folder keeps its own where TMDB has none, and none is made up', async t => {
  const h = await shelf(t, ['Fog (1999)/Season 01', 'Mist/Season 01'], [['1', 'Fog', null], ['2', 'Mist', null]])
  assert.deepEqual(h.items().map(item => [item.diff.changed, item.issues.length]), [[false, 0], [false, 0]])
  // Another show's folder says nothing of this one's year.
  h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.items()[0].path, overrides: { showName: 'Haze' } })
  assert.equal(h.items()[0].proposedRelativePath, native('Haze/Season 01/Haze - S01E01 - Pilot.mkv'))
})

test('show year: a library may still have none', async t => {
  const h = await shelf(t, ['Lamp (2005)/Season 01'], [['1', 'Lamp', '2005']], { layout: 'simple' })
  assert.deepEqual(seen(h), [[native('Lamp/Season 01/Lamp - S01E01 - Pilot.mkv'), ['Show folder should be "Lamp"']]])
})
