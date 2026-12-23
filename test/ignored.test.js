const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { scan } = require('../src/main/scanner')
const mediaTypes = require('../src/main/media')
const { isIgnoredFolder, isHidden } = require('../src/main/ignored')
const { preflight } = require('../src/main/preflight')
const { pruneEmptyAncestors } = require('../src/main/executor')

// Every path is a file, unless it ends in a slash.
function fixture(tree) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-ignored-'))
  for (const rel of tree) {
    fs.mkdirSync(path.join(root, rel.endsWith('/') ? rel : path.dirname(rel)), { recursive: true })
    if (!rel.endsWith('/')) fs.writeFileSync(path.join(root, rel), '')
  }
  return root
}

async function found(id, tree) {
  const { detectItem, filesIn } = mediaTypes.get(id)
  const { items, skipped } = await scan(fixture(tree), { detectItem, filesIn, options: {} })
  const names = list => list.map(i => i.relativePath.split(path.sep).join('/'))
  return { items: names(items), skipped: names(skipped) }
}

test('ignored: system folders by their whole name, and nothing that resembles one', () => {
  for (const name of [
    '@eaDir', '#recycle', '#snapshot', '.@__thumb', '@Recycle', '@Recently-Snapshot', '$RECYCLE.BIN', '$Recycle.Bin',
    'System Volume Information', 'lost+found', '.Trashes',
  ]) assert.equal(isIgnoredFolder(name), true, name)
  for (const name of [
    'Recycle', 'recycle', '#recycled', '@eaDir 2', 'Lost+Found', 'Lost + Found', 'System Volume', '#1 Record',
    '...And Justice for All', '..', '$ (1971)',
  ]) assert.equal(isIgnoredFolder(name), false, name)
  assert.equal(isHidden('._Heat.mkv'), true)
})

test('ignored: a Synology index beside or inside an item leaves it whole, for every type', async () => {
  const cases = [
    ['movies', ['Heat (1995)/heat.mkv', 'Heat (1995)/@eaDir/heat.mkv/thumb.jpg'], ['Heat (1995)']],
    ['movies', ['Heat (1995)/CD1/heat.avi', 'Heat (1995)/CD1/@eaDir/heat.avi/thumb.jpg', 'Heat (1995)/CD2/heat.avi'], ['Heat (1995)']],
    ['audiobooks', ['A/Book/CD1/1.mp3', 'A/Book/CD2/1.mp3', 'A/Book/@eaDir/CD1/thumb.jpg'], ['A/Book']],
    ['tv', ['Show/Season 01/S01E01.mkv', 'Show/Season 01/@eaDir/S01E01.mkv/thumb.jpg'], ['Show/Season 01/S01E01.mkv']],
    ['music', ['A/B/01.flac', 'A/B/@eaDir/01.flac/thumb.jpg'], ['A/B/01.flac']],
  ]
  for (const [id, tree, items] of cases) assert.deepEqual(await found(id, tree), { items, skipped: [] }, tree[1])
})

test('ignored: nothing in a recycle bin or a snapshot is an item, for any type', async () => {
  const file = { audiobooks: '01.m4b', movies: 'h.mkv', tv: 'S01E01.mkv', music: '01.flac' }
  for (const [id, name] of Object.entries(file)) {
    const tree = ['#recycle', '@Recycle', '$RECYCLE.BIN', '#snapshot'].map(bin => `${bin}/Some One/Thing/${name}`)
    assert.deepEqual(await found(id, [...tree, `Real/Thing/${name}`]).then(r => r.items.length), 1, id)
  }
})

test('ignored: an item in a folder whose name starts with several dots is found', async () => {
  assert.deepEqual((await found('movies', ['...And Justice for All (1979)/x.mkv'])).items, ['...And Justice for All (1979)'])
  assert.deepEqual((await found('music', ['Metallica/...And Justice for All/01 - Blackened.flac'])).items,
    ['Metallica/...And Justice for All/01 - Blackened.flac'])
  assert.deepEqual((await found('movies', ['.hidden/x.mkv'])).items, [])
})

test('ignored: preflight reads a folder as the scan does', () => {
  const check = (id, tree, from, to) => {
    const root = fixture(tree)
    const { looksLikeItemFolder, capabilities, discOf } = mediaTypes.get(id)
    const item = { path: path.join(root, from), proposedPath: path.join(root, to), kind: 'folder' }
    return preflight([item], { items: [item] }, root, { looksLikeItemFolder, capabilities, discOf })[0]
  }
  // Scans stored by an earlier version, which split these.
  assert.match(check('movies', ['Heat (1995)/CD1/h.avi', 'Heat (1995)/CD1/@eaDir/h.avi/', 'Heat (1995)/CD2/h.avi'],
    'Heat (1995)/CD2', 'Heat/').reason, /one disc of the film/)
  assert.match(check('audiobooks', ['A/Book/CD1/1.mp3', 'A/Book/CD2/1.mp3', 'A/Book/@eaDir/'],
    'A/Book/CD2', 'A/Other').reason, /one disc of the book/)
  assert.match(check('movies', ['#recycle/Heat (1995)/h.mkv'], '#recycle/Heat (1995)', 'Heat (1995)').reason, /inside #recycle/)
})

test('ignored: a numbered book is still a book', () => {
  const check = (tree, from) => {
    const root = fixture(tree)
    const { looksLikeItemFolder, capabilities, discOf } = mediaTypes.get('audiobooks')
    const item = { path: path.join(root, from), proposedPath: path.join(root, 'A/One'), kind: 'folder' }
    return preflight([item], { items: [item] }, root, { looksLikeItemFolder, capabilities, discOf })[0]
  }
  assert.deepEqual(check(['A/1/1.mp3', 'A/Other/1.mp3'], 'A/1'), { ok: true })
  // Each with discs of its own: the folder above them holds books, not discs.
  assert.deepEqual(check(['S/1/CD1/1.mp3', 'S/1/CD2/1.mp3', 'S/2/CD1/1.mp3'], 'S/1'), { ok: true })
})

test('ignored: nothing is moved into a system folder', () => {
  const check = (kind, tree, from, to) => {
    const root = fixture(tree)
    const { looksLikeItemFolder, capabilities } = mediaTypes.get('movies')
    const item = { path: path.join(root, from), proposedPath: path.join(root, to), kind }
    return preflight([item], { items: [item] }, root, { looksLikeItemFolder, capabilities })[0]
  }
  assert.match(check('folder', ['a/a.mkv'], 'a', 'lost+found').reason, /destination is inside lost\+found/)
  assert.match(check('file', ['a.mkv'], 'a.mkv', '#recycle/a.mkv').reason, /destination is inside #recycle/)
})

test('ignored: a folder holding only a system folder is not pruned', () => {
  const root = fixture(['Artist/Album/@eaDir/01.flac/'])
  pruneEmptyAncestors(path.join(root, 'Artist/Album'), root)
  assert.ok(fs.existsSync(path.join(root, 'Artist/Album/@eaDir/01.flac')))
})
