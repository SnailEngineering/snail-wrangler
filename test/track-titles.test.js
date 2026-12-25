const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const music = require('../src/main/media/music')
const musicbrainz = require('../src/main/media/music/musicbrainz')
const { NOT_SAFE } = require('../src/main/media/music/filters')
const { titleAgrees, placeDisagrees } = require('../src/main/media/music/title')
const { scanned } = require('./support/scanned')
const { library } = require('./support/albums')

// A match called something other than the file is never a safe fix: whether two
// titles are one song's, and what "Select safe fixes" takes because of it.

const says = (own, title, metadata = {}) => titleAgrees({ trackTitle: own }, { title, ...metadata })

test('titles: another song, however much alike it looks', () => {
  for (const [own, title] of [
    ['Xray', 'Alpha'], ['Intro', 'Outro'], ['Alpha, Part 1', 'Alpha, Part 2'], ['Alpha (Pt. II)', 'Alpha (Part 3)'], ['Alpha', 'Alpha, Part 1'],
    ['Sunday Morning', 'Monday Morning'], ['Last Night', 'Last Light'], ['Last Flight', 'Last Fight'], ['Love Me', 'Love Me Do'], ['1979', '1980'],
    ['Symphony No. 5: I. Allegro', 'Symphony No. 5: II. Andante'], ['Alpha - Bravo', 'Alpha'], ['Alpha / Bravo', 'Alpha'],
    // The same song, and another recording of it.
    ['Alpha (Live)', 'Alpha'], ['Alpha', 'Alpha (live)'], ['Alpha (Remix)', 'Alpha'], ['Alpha - Acoustic', 'Alpha'], ['Alpha (Live / 2011 Remaster)', 'Alpha'],
    ['Alpha (Day Mix)', 'Alpha (Night Mix)'], ['Alpha (Take 1)', 'Alpha (Take 2)'], ['Alpha (Reprise)', 'Alpha'],
    // Nothing to compare them by but being the same.
    ['さくらんぼ', 'さくら'], ['Ёлка', 'Елка'], ['Пушкин', 'Pushkin'], ['A', 'B'], ['?', '...'], ['Go', 'No'],
  ]) assert.equal(says(own, title), false, `${own} | ${title}`)
})

test('titles: the same song, as taggers spell it', () => {
  for (const [own, title, metadata] of [
    ['ALPHA', 'Alpha'], ["Don't Stop", 'Don’t Stop'], ['Alpha & Bravo', 'Alpha and Bravo'], ['Café', 'Cafe'], ['Mørk', 'Mork'], ['The Alpha', 'Alpha'],
    ['Alpha (feat. Dee)', 'Alpha'], ['Alpha', 'Alpha ft. Dee'], ['Alpha (Remastered)', 'Alpha'], ['Alpha - 2011 Remaster', 'Alpha'], ['Alpha - Remastered 2009', 'Alpha (2015 Remaster)'],
    ['Alpha (Album Version)', 'Alpha'], ['Alpha [Bonus Track]', 'Alpha'], ['Alpha (From "The Film")', 'Alpha'], ['(I Can’t Get No) Alpha', 'Alpha'],
    ['Alpha, Pt. 2', 'Alpha (Part II)'], ['Alpha (Live)', 'Alpha (live at the Hall, 1970)'], ['Alpha - Live', 'Alpha (Live)'], ['Favourite Hammer', 'Favorite Hamer'],
    ['A Very Long Song Name That Will', 'A Very Long Song Name That Will Not Fit'.slice(0, 31)], ['A Rather Long Song Name That W', 'A Rather Long Song Name That Will Not Fit'],
    ['さくら', 'さくら'], ['?', '?'],
    ['Alpha (Live at Leeds)', 'Alpha', { album: 'Live at Leeds' }], ['Alpha (Mono)', 'Alpha', { album: 'Record', edition: 'mono' }],
    ['The Examples - Alpha', 'Alpha', { artist: 'The Examples' }], ['Examples - Alpha', 'Alpha', { albumArtist: 'The Examples' }], ['01 Alpha', 'Alpha', { track: 1 }],
  ]) assert.equal(says(own, title, metadata), true, `${own} | ${title}`)
})

test('titles: a file with none of its own has nothing to disagree with but where it is', () => {
  for (const own of ['', 'Track 03', 'AudioTrack 03', 'Untitled']) assert.equal(titleAgrees({ trackTitle: own, folderName: '03.mp3' }, { title: 'Alpha' }), null, own)
  assert.equal(says('Untitled', 'Untitled'), true)
  const at = (item, disc = 1) => placeDisagrees({ folderName: '01.mp3', albumFolder: 'First Record', ...item }, { disc })
  assert.equal(at({}), false)
  assert.equal(at({ folderDisc: 2 }), true)
  assert.equal(at({ folderDisc: 2 }, 2), false)
  for (const albumFolder of ['First Record (Disc 2)', 'First Record CD2', 'First Record (Bonus Disc)']) assert.equal(at({ albumFolder }), true, albumFolder)
  assert.equal(at({ albumFolder: 'First Record CD2' }, 2), false)
  assert.equal(at({ folderName: 'A1.mp3' }), false)
  assert.equal(at({ folderName: 'B1.mp3' }), true)
  assert.equal(at({ folderName: 'B1.mp3', tags: { track: 6 } }), false, 'its tags count on')
})

test('titles: whose remix, which demo and where it was played are not dropped for the record being of those', () => {
  for (const [own, title, album] of [
    ['Harrow (Hexley Remix)', 'Harrow (Muntle Remix)', 'Harrow Remix EP'], ['Harrow (Hexley Remix)', 'Harrow', 'Harrow Remix EP'],
    ['Harrow (Live in Dunmarrow, 1991)', 'Harrow (live in Quillmoor, 1987)', 'Live Recordings'], ['Harrow (Demo 2)', 'Harrow (Demo 1)', 'Demo Tape'],
    ['Harrow (Demo 2)', 'Harrow', 'Demo Tape'], ['Harrow (Live, Part 2)', 'Harrow', 'Live Recordings'], ['Harrow (Live 2)', 'Harrow (Live)', 'Live Recordings'],
  ]) assert.equal(says(own, title, { album }), false, `${own} | ${title}`)
  for (const [own, title, album] of [
    ['Harrow (Remix)', 'Harrow', 'Harrow Remix EP'], ['Harrow (Demo)', 'Harrow', 'Demo Tape'], ['Harrow (Hexley Remix)', 'Harrow (hexley remix)', 'Harrow Remix EP'],
    ['Harrow (Live in Dunmarrow, 1991)', 'Harrow', 'Live Recordings'], ['Harrow (Live)', 'Harrow (live in Dunmarrow, 1991)', 'Live Recordings'],
    ['Harrow (En Vivo)', 'Harrow', 'Quillmoor en Vivo'],
    // A live record that does not use the word.
    ['Harrow (Live)', 'Harrow', 'Quillmoor in Concert'], ['Harrow (Live in Dunmarrow)', 'Harrow', 'Dunmarrow Unplugged'],
  ]) assert.equal(says(own, title, { album }), true, `${own} | ${title}`)
  assert.equal(says('Harrow (Live)', 'Harrow', { album: 'Quillmoor' }), false)
})

test('titles: a guest does not hide what comes after', () => {
  for (const [own, title] of [
    ['Harrow feat. Orla - Live', 'Harrow'], ['Harrow feat. Orla Live', 'Harrow'], ['Harrow (feat. Orla) [Live]', 'Harrow'], ['Harrow (feat. Orla, Live)', 'Harrow'],
    ['Harrow feat. Orla, Pt. 1', 'Harrow feat. Orla, Pt. 2'], ['Harrow feat. Orla Part 1', 'Harrow'], ['Harrow feat. Orla, Vol. 2', 'Harrow'],
    ['Harrow feat. Orla II', 'Harrow feat. Orla III'], ['Harrow feat. Orla / Quillmoor', 'Harrow'],
  ]) assert.equal(says(own, title), false, `${own} | ${title}`)
  for (const [own, title] of [
    ['Harrow feat. Orla & Muntle', 'Harrow'], ['Harrow feat. Orla - 2011 Remaster', 'Harrow'], ['Harrow feat. Orla, Pt. 2', 'Harrow, Part 2'], ['Harrow feat. Hexley 5', 'Harrow'],
    ['Harrow feat. Orla - Live', 'Harrow (Live)'],
  ]) assert.equal(says(own, title), true, `${own} | ${title}`)
})

test('titles: a placeholder with a number is that one', () => {
  for (const [own, title, track] of [['Untitled 1', 'Untitled 2', 2], ['Untitled 1', 'Untitled 2', 1], ['Track 1', 'Track 2', 2], ['Track 1', 'Harrow', 2]]) {
    assert.equal(says(own, title, { track }), false, `${own} | ${title}`)
  }
  assert.equal(says('Track 02', 'Harrow', { track: 2 }), null)
  assert.equal(says('Untitled', 'Harrow', { track: 2 }), null)
})

test('titles: a title cut short agrees unless a number or a version was cut', () => {
  const thirty = s => s.padStart(30, 'Quillmoor and Dunmarrow Harrow ').slice(-30)
  for (const [own, title] of [
    [thirty(' Harrow Part I'), `${thirty(' Harrow Part I')}I`], [thirty(' Session 1'), `${thirty(' Session 1')}2`], [thirty(' Orla Pa'), `${thirty(' Orla Pa')}rt 2`],
    [thirty(' Orla'), `${thirty(' Orla')} Remix`], [thirty(' Orla Li'), `${thirty(' Orla Li')}ve`],
    ['The Quillmoor Harrow...', 'The Quillmoor Harrow 2'], ['The Quillmoor Harrow...', 'The Quillmoor Harrow Remix'], ['The Quillmoor Harrow…', 'The Quillmoor Harrow (Live)'],
    ['Harrow...', 'Harrow Down the Lane'], ['The Quillmoor Harrow', 'The Quillmoor Harrow Down the Lane'],
  ]) assert.equal(says(own, title), false, `${own} | ${title}`)
  for (const [own, title] of [
    ['The Quillmoor Harrow...', 'The Quillmoor Harrow Down the Lane'], ['The Quillmoor Har…', 'The Quillmoor Harrow Down the Lane'],
    [thirty(' Orla Do'), `${thirty(' Orla Do')}wn the Lane`],
  ]) assert.equal(says(own, title), true, `${own} | ${title}`)
})

test('titles: a version is one in any language, a key is its own, and a tag may have litter in it', () => {
  for (const said of ['En Vivo', 'En Directo', 'Rework', 'Orla Reworked', 'Bootleg', 'Refix', 'VIP', 'ライブ', 'ライブバージョン', 'Acústico', 'Ao Vivo', 'Akustik', '现场版', '라이브', 'Mashup']) {
    assert.equal(says(`Harrow (${said})`, 'Harrow'), false, said)
    assert.equal(says(`Harrow (${said})`, `Harrow (${said.toLowerCase()})`), true, said)
  }
  for (const [own, title] of [['Prelude in C', 'Prelude in C#'], ['Prelude in B', 'Prelude in B♭'], ['C', 'C♯'], ['Harrow No. 4', 'Harrow #5'], ['Orla &amp; Muntle', 'Orla'], ['Harrow.mp3', 'Muntle']]) {
    assert.equal(says(own, title), false, `${own} | ${title}`)
  }
  for (const [own, title] of [
    ['Prelude in C#', 'Prelude in C♯'], ['Prelude in C Sharp Minor', 'Prelude in C# Minor'], ['Harrow No. 4', 'Harrow #4'], ['Harrow 4', 'Harrow #4'],
    ['Orla &amp; Muntle', 'Orla & Muntle'], ['Orla&#39;s Harrow', 'Orla’s Harrow'], ['Harrow.mp3', 'Harrow'], ['Harrow (Remastered).flac', 'Harrow'],
  ]) assert.equal(says(own, title), true, `${own} | ${title}`)
})

test('titles: two numbers side by side are not one longer number', () => {
  for (const [own, title] of [
    ['Sonata Op. 10 No. 1', 'Sonata Op. 101'],
    ['Sonata Op. 10 No. 2: I. Allegro', 'Sonata Op. 102: I. Allegro'],
    ['Harrow 1 No. 2', 'Harrow 12'],
    ['Harrow 1, Part 2', 'Harrow 12'],
  ]) {
    assert.equal(says(own, title), false, `${own} / ${title}`)
    assert.equal(says(title, own), false, `${title} / ${own}`)
  }
  assert.equal(says('Sonata Op.10 No.1', 'Sonata, Op. 10 #1'), true)
  assert.equal(says('Harrow12', 'Harrow 12'), true)
})

test('titles: called exactly what another track is, a file is not safe as this one', () => {
  const record = { ...release('Harrow (Album Version)', 'Harrow', 'Muntle', 'Muntle'), releaseId: 'r', album: 'Quillmoor', albumArtist: 'Orla' }
  const sure = (trackTitle, track) => {
    const item = { trackTitle, track, disc: 1, folderName: `0${track}.mp3`, path: '' }
    return musicbrainz.buildProposal(item, musicbrainz.fromRelease(item, record, musicbrainz.placeTrack(item, record)), 'root', { matchScore: 1 }).confidence
  }
  assert.equal(says('Harrow', 'Harrow (Album Version)'), true, 'its title alone would do')
  assert.equal(sure('Harrow', 1), 0.4)
  assert.equal(sure('Harrow', 2), 1)
  assert.equal(sure('Harrow (Remastered)', 1), 1)
  assert.equal(sure('Muntle', 3), 1)
  assert.equal(sure('Muntle', 4), 1, 'a title on the record twice')
  assert.equal(sure('', 1), 1)
})

// --- which track it is ----------------------------------------------------

const release = (...titles) => ({ discs: [{ disc: 1, tracks: titles.map((title, i) => ({ track: i + 1, title })) }] })
const placed = (title, ...titles) => musicbrainz.placeTrack({ trackTitle: title, folderName: `${title}.mp3`, track: null, disc: 1 }, release(...titles))?.track

test('titles: a track with no number is the one by its very title, or the only one like it', () => {
  assert.equal(placed('Bravo Song Title (Live)', 'Bravo Song Title', 'Bravo Song Title (Live)'), 2)
  assert.equal(placed('Bravo Song Title', 'Bravo Song Title (Live)', 'Bravo Song Title'), 2)
  assert.equal(placed('Bravo (feat. Dee)', 'Alpha', 'Bravo'), 2)
  assert.equal(placed('Bravo', 'Bravo', 'Alpha', 'Bravo'), undefined, 'two of that title')
  assert.equal(placed('Bravo (Remastered)', 'Bravo (feat. Dee)', 'Bravo'), undefined, 'two that would do')
  assert.equal(placed('Bravo Song Title (Live)', 'Alpha', 'Bravo Song Title'), 2, 'shown, and not safe: see below')
  assert.equal(placed('Charlie', 'Alpha', 'Bravo'), undefined)
})

test('titles: on a release of several discs, a title two of them have names no track', () => {
  const two = { discs: [{ disc: 1, tracks: [{ track: 1, title: 'Intro' }] }, { disc: 2, tracks: [{ track: 1, title: 'Intro' }, { track: 2, title: 'Alpha' }] }] }
  const on = (title, track) => musicbrainz.placeTrack({ trackTitle: title, track, disc: null }, two)
  assert.equal(on('Intro', 1), null)
  assert.equal(on('Alpha', 2).disc, 2)
})

test('titles: what an earlier scan matched holds only while its title does', () => {
  const holds = (item, metadata) => musicbrainz.stillHolds({ disc: 1, track: 1, folderName: '01.mp3', ...item }, { source: 'musicbrainz', titleChecked: true, disc: 1, discTotal: 1, ...metadata })
  assert.equal(holds({ trackTitle: 'Xray' }, { title: 'Alpha' }), false)
  assert.equal(holds({ trackTitle: 'Alpha (Remastered)' }, { title: 'Alpha' }), true)
  assert.equal(holds({ trackTitle: '' }, { title: 'Alpha' }), true)
  assert.equal(holds({ trackTitle: 'Alpha (Remastered)', track: null }, { title: 'Alpha' }), false, 'found by its title, and that is not it')
  assert.equal(holds({ trackTitle: 'Alpha (Remastered)' }, { title: 'Alpha', titleChecked: undefined }), false, 'the record was not looked through for it')
  assert.equal(holds({ trackTitle: 'Alpha' }, { title: 'Alpha', titleChecked: undefined }), true)
  // Nobody said which disc, and there are two.
  assert.equal(holds({ disc: null, trackTitle: 'Alpha' }, { title: 'Alpha', discTotal: 2 }), true)
  assert.equal(holds({ disc: null, trackTitle: 'Alpha (Remastered)' }, { title: 'Alpha', discTotal: 2 }), false)
  assert.equal(holds({ disc: null, trackTitle: '' }, { title: 'Alpha', discTotal: 2 }), false)
})

// --- a whole library ------------------------------------------------------

const rel = item => item.relativePath.split(path.sep).join('/')

// What "Select safe fixes" takes, held against what is known of each file.
function safely(h, answers) {
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear' })
  const { safe } = h.operations.getActionCounts(h.scanId, { filter: 'all' })
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe' })
  const taken = h.operations.getApproved(h.scanId)
  assert.equal(taken.length, safe, 'the button counts what it takes')
  const paths = new Set(taken.map(rel))
  return {
    taken: paths,
    wrong: taken.filter(item => !answers.get(rel(item)).titles.includes(item.metadata.title)).map(item => `${rel(item)} -> ${item.metadata.title}`),
    missed: [...answers].filter(([at, { ordinary }]) => ordinary && !paths.has(at)).map(([at]) => at),
  }
}

// The condition in SQL, said again in JavaScript.
const bare = s => String(s ?? '').replace(/[A-Z]/g, c => c.toLowerCase()).replace(/&/g, 'and').replace(/['’‘".…,!?\-_() ]/g, '')
function notSafe({ name, edited, extra, metadata }) {
  if (edited || metadata?.source !== 'musicbrainz') return false
  if (extra.lookupLeft != null) return true
  if (metadata.titleChecked != null) return false
  if (bare(extra.trackTitle)) return bare(extra.trackTitle) !== bare(metadata.title)
  const disc = metadata.disc ?? 1
  return ((metadata.discTotal ?? 1) > 1 && (extra.folderDisc ?? extra.disc) == null) ||
    (extra.folderDisc ?? disc) !== disc || (extra.disc ?? disc) !== disc || /cd|disc|disk/i.test(extra.albumFolder ?? '') || /^[bdfh]\d/i.test(name)
}

test('titles: in a library of every shape, no safe fix gives a file another song\'s title', async t => {
  const { files, answers, seed } = library()
  const h = await scanned(t, 'music', files, seed)
  const rows = () => h.db.prepare(`SELECT name, edited, extra, metadata, (${NOT_SAFE}) AS out FROM item WHERE scan_id = ?`).all(h.scanId)
    .map(row => ({ ...row, extra: JSON.parse(row.extra), metadata: JSON.parse(row.metadata) }))
  const agreed = () => { for (const row of rows()) assert.equal(!!row.out, notSafe(row), `${row.name} ${JSON.stringify(row.extra)}`) }

  const fresh = safely(h, answers)
  assert.deepEqual(fresh.wrong, [])
  assert.deepEqual(fresh.missed, [], 'and every ordinary album is still safe')
  agreed()
  assert.ok(rows().every(row => !row.out || row.extra.lookupLeft), 'no title scanned now is left to the condition in SQL')

  // As a version before this left them: every match as sure as its record.
  h.db.prepare(`UPDATE item SET confidence = 1, metadata = json_remove(metadata, '$.titleChecked', '$.discAssumed')
    WHERE scan_id = ? AND json_extract(metadata, '$.source') = 'musicbrainz'`).run(h.scanId)
  agreed()
  const before = safely(h, answers)
  assert.deepEqual(before.wrong, [])
  assert.deepEqual(new Set(before.missed.map(at => answers.get(at).shape)), new Set(['ok: spelt otherwise']), 'only another spelling waits for a scan')
  assert.ok(before.missed.length <= 60, `${before.missed.length} of 90`)
  // The disc unknown, or the row edited since.
  h.db.prepare("UPDATE item SET extra = json_remove(extra, '$.disc', '$.trackTitle') WHERE scan_id = ? AND id % 3 = 0").run(h.scanId)
  h.db.prepare('UPDATE item SET edited = 1 WHERE scan_id = ? AND id % 7 = 0').run(h.scanId)
  agreed()
  h.db.prepare('UPDATE item SET edited = 0 WHERE scan_id = ?').run(h.scanId)

  // The next scan carries none of it forward.
  h.scanId = await h.scan()
  assert.deepEqual(safely(h, answers), fresh)
})

test('titles: a match that is not safe is still shown, and says how unsure it is', async t => {
  const { files, answers, seed } = library()
  const some = files.filter(([at]) => ['another record', 'near misses'].includes(answers.get(at).shape)).slice(0, 20)
  const h = await scanned(t, 'music', some, seed)
  for (const item of h.items()) {
    assert.equal(item.metadata.source, 'musicbrainz')
    assert.ok(item.proposedRelativePath)
    assert.equal(item.confidence, 0.4)
  }
  assert.equal(music.notSafe, NOT_SAFE)
})
