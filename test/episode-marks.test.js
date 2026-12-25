const test = require('node:test')
const assert = require('node:assert/strict')
const { scanned, native } = require('./support/scanned')
const { parseEpisodeName } = require('../src/main/media/tv/episode')

// Which episodes a name says a file holds, and what only looks as if it said so.

const reads = name => { const { season, episodes, title } = parseEpisodeName(`${name}.mkv`); return [season, episodes, title] }

test('episode marks: every way of writing two episodes is two', () => {
  for (const [name, episodes, title = ''] of [
    ['S01E01-S01E02', [1, 2]], ['S01E03 S01E04', [3, 4]], ['S01E07+08', [7, 8]], ['S01E07+E08', [7, 8]], ['S01E07 & 08', [7, 8]], ['1x03-1x04', [3, 4]],
    ['1x03-04', [3, 4]], ['1x03x04', [3, 4]], ['1x03 1x04', [3, 4]], ['1x03x04x05', [3, 4, 5]], ['S01E01–02', [1, 2]], ['S01E01 and S01E02', [1, 2]],
    ['Show.S01E01.S01E02.S01E03.1080p.x264-GRP', [1, 2, 3]], ['S01E01-S01E02 - Tide', [1, 2], 'Tide'], ['S01E01 - 02 - Tide', [1, 2], 'Tide'], ['S01E01 - 02', [1, 2]],
    ['S01E01-E02', [1, 2]], ['S01E01-02', [1, 2]], ['S01E01-03', [1, 3]], ['S01E01 - 03', [1, 3]], ['S01E03 S01E03 Tide', [3], 'Tide'],
  ]) assert.deepEqual(reads(name), [1, episodes, title], name)
})

test('episode marks: a number a title begins with is the title\'s', () => {
  for (const [name, episode, title] of [
    ['S01E05 - 24 Hours', 5, '24 Hours'], ['Show.S01E05.-.24.Hours.1080p', 5, '24 Hours'], ['1x05 - 24 Hours', 5, '24 Hours'], ['S01E05 - 3 Men', 5, '3 Men'],
    ['S01E05 - 1984', 5, '1984'], ['S01E08, 9 Lives', 8, '9 Lives'], ['S01E05-1080p', 5, ''], ['S01E15 - S01E01 Again', 15, 'S01E01 Again'], ['S01E27 - E5', 27, 'E5'], ['S01E05-720p-GRP', 5, ''], ['S01E05-10bit', 5, ''],
  ]) assert.deepEqual(reads(name), [1, [episode], title], name)
})

test('episode marks: two episodes of two seasons are no one\'s', () => {
  for (const name of ['S01E10-S02E01', '1x10-2x01', 'S01E09-S01E10-S02E01']) assert.deepEqual(reads(name).slice(0, 2), [null, []], name)
})

test('episode marks: a resolution is no season', () => {
  for (const size of ['1280x720', '1920x1080', '[1920x1080]', '(1280 x 720)', '640x480', '1920x800', '3840x2160p', '[16x9]']) {
    assert.deepEqual(reads(`The Show 07 ${size}`), [null, [], ''], size)
    assert.equal(parseEpisodeName(`The Show - 07 ${size.includes('[') ? size : `[${size}]`}.mkv`).absolute, 7, size)
    assert.deepEqual(reads(`The.Show.S01E07.Tide.${size}`).slice(0, 2), [1, [7]], size)
    assert.deepEqual(reads(`${size} The Show 1x07`).slice(0, 2), [1, [7]], size)
  }
  assert.deepEqual(reads('The Show 2019x03'), [2019, [3], ''])
  assert.deepEqual(reads('The Show 2019x120 Tide'), [2019, [120], 'Tide'])
})

test('episode marks: files of two episodes are named for both and taken by no bulk action, moved, scanned again and undone', async t => {
  const show = { showId: '7', showName: 'Lantern Bay', originalName: 'Lantern Bay', showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 30 }] }
  const files = ['S01E01-S01E02', 'S01E03 S01E04', 'S01E07+08', '1x09-1x10', 'S01E05 - 24 Hours', 'S01E11-S02E01', 'Lantern Bay 12 1280x720']
  const h = await scanned(t, 'tv', files.map(name => `Lantern Bay/Season 1/${name}.mkv`), cache => {
    cache.setBySearch('Lantern Bay', null, { metadata: show, matchScore: 1 })
    cache.setById('7:s1', { metadata: { episodes: Array.from({ length: 30 }, (_, i) => ({ episode: i + 1, title: i === 4 ? '24 Hours' : `Tale ${i + 1}` })) } })
  })
  const to = name => h.items().find(item => item.folderName === `${name}.mkv`).proposedRelativePath
  const filed = name => native(`Lantern Bay/Season 01/Lantern Bay - ${name}.mkv`)
  assert.deepEqual(files.map(to), [filed('S01E01-E02 - Tale 1'), filed('S01E03-E04 - Tale 3'), filed('S01E07-E08 - Tale 7'), filed('S01E09-E10 - Tale 9'), filed('S01E05 - 24 Hours'), null, null])
  for (const mode of ['safe', 'fixable']) {
    h.operations.approveMatching(h.scanId, { filter: 'all', mode })
    assert.deepEqual(h.operations.getApproved(h.scanId).map(item => item.folderName), ['S01E05 - 24 Hours.mkv'])
  }
  for (const item of h.items()) if (item.changed) h.operations.approveItem(h.scanId, item.path, true)
  const { results, batchId } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.ok(results.length === 5 && results.every(r => r.status === 'moved'))
  h.scanId = await h.scan()
  assert.deepEqual(h.items().filter(item => item.changed), [])
  assert.equal(h.items().filter(item => item.issues.some(i => i.code === 'multi_episode')).length, 4)
  await h.operations.undoBatch(h.library.id, batchId)
  h.scanId = await h.scan()
  assert.deepEqual(h.items().map(item => item.folderName).sort(), files.map(name => `${name}.mkv`).sort())
})
