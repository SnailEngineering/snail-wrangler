const { id3 } = require('./scanned')

// A music library of made-up albums whose right answers are known: ordinary ones,
// and every shape found so far in which a file could be given another song's name.

const FIRST = ['Silver', 'Broken', 'Golden', 'Paper', 'Distant', 'Hollow', 'Electric', 'Quiet', 'Burning', 'Frozen', 'Crooked', 'Velvet']
const SECOND = ['River', 'Mirror', 'Engine', 'Garden', 'Harbour', 'Signal', 'Mountain', 'Window', 'Letter', 'Shadow', 'Carnival']
// Two of one word each way, so that no album has a title twice.
const songs = (seed, n) => Array.from({ length: n }, (_, i) => `${FIRST[(seed + i * 5) % 12]} ${SECOND[(seed * 3 + i) % 11]}`)

// The same song, as a tagger and a database may each spell it: [file, release].
const SPELLINGS = [
  t => [t, t],
  t => [t.toUpperCase(), t],
  t => [`${t} (feat. Dee Jay)`, t],
  t => [t, `${t} (feat. Dee Jay)`],
  t => [`${t} ft. Dee Jay`, t],
  t => [`${t} (Remastered)`, t],
  t => [`${t} - 2011 Remaster`, t],
  t => [`${t} (2009 Digital Remaster)`, t],
  t => [t.replace(' ', '_'), t],
  t => [`The ${t}`, t],
  t => [`${t}, Pt. 1`, `${t}, Part 1`],
  t => [`${t} (Part II)`, `${t}, Part 2`],
  t => [`${t} and Me`, `${t} & Me`],
  t => [`Don't Stop ${t}`, `Don’t Stop ${t}`],
  t => [`Dont Stop ${t}`, `Don’t Stop ${t}`],
  t => [`${t} Rockin`, `${t} Rockin’`],
  t => [`Cafe ${t}`, `Café ${t}`],
  t => [`Björk's ${t}`, `Bjork’s ${t}`],
  t => [`${t} (From "The Film")`, t],
  t => [`${t} (Album Version)`, t],
  t => [`${t} [Bonus Track]`, t],
  t => [`${t}...`, `${t}…`],
  t => [`(You Are) ${t}`, `You Are ${t}`],
  t => [`${t} (Live)`, `${t} (live)`],
  t => [`${t} of the Everlasting Morning`.slice(0, 30), `${t} of the Everlasting Morning`],
  t => [t.replace(/(.)$/, '$1$1'), t],
  () => ['さくら', 'さくら'],
  () => ['1979', '1979'],
  () => ['Intro', 'Intro'],
]

const pad = n => String(n).padStart(2, '0')

function library(rounds = 9) {
  const files = []
  const releases = []
  const answers = new Map()
  let made = 0

  // `discs` is what the release has; `tracks` is what is on the disk, each with
  // the title it should be given at most: its own, or the one the release has.
  function album(shape, { discs, tracks, folder = n => n, more = {} }) {
    const seed = made++
    const name = `Record ${seed}`
    const releaseId = `00000000-0000-4000-8000-${String(seed).padStart(12, '0')}`
    releases.push([name, {
      releaseId, releaseGroupId: null, album: name, albumArtist: 'The Examples', year: '1999', edition: null, coverUrl: null,
      discTotal: discs.length, trackTotal: discs.flat().length,
      discs: discs.map((titles, d) => ({ disc: d + 1, tracks: titles.map((title, i) => ({ track: i + 1, title, artist: 'The Examples' })) })),
    }])
    for (const track of tracks) {
      const path = `The Examples/${folder(name)}/${track.file}.mp3`
      files.push([path, id3({ ...(track.title ? { TIT2: track.title } : {}), TPE1: 'The Examples', TALB: name, ...more, ...track.tags })])
      answers.set(path, { shape, ordinary: shape.startsWith('ok'), titles: [track.title, track.is].filter(Boolean) })
    }
  }
  const numbered = (titles, more = () => ({})) => titles.map((title, i) => ({ file: `${pad(i + 1)}`, title, is: title, ...more(title, i) }))

  for (let n = 0; n < rounds; n++) {
    const one = songs(n, 10)
    const two = songs(n + 40, 10).map(t => `${t} Again`)

    // --- as they should be ---
    album('ok: numbered by its name', { discs: [one], tracks: numbered(one) })
    const spelt = one.map((t, i) => SPELLINGS[(n * 10 + i) % SPELLINGS.length](t))
    album('ok: spelt otherwise', { discs: [spelt.map(s => s[1])], tracks: spelt.map(([title, is], i) => ({ file: pad(i + 1), title, is })) })
    album('ok: two discs', { discs: [one, two], tracks: [...numbered(one, (_, i) => ({ file: `CD1/${pad(i + 1)}` })), ...numbered(two, (_, i) => ({ file: `CD2/${pad(i + 1)}` }))] })
    album('ok: all tags', { discs: [one], tracks: numbered(one, (_, i) => ({ tags: { TRCK: `${i + 1}` } })) })
    album('ok: no title', { discs: [one], tracks: numbered(one, title => ({ title: null, is: title })) })
    album('ok: no number', { discs: [one], tracks: numbered(one, title => ({ file: title.toLowerCase() })) })
    album('ok: vinyl, first side', { discs: [one], tracks: numbered(one, (_, i) => ({ file: `A${i + 1}` })) })

    // --- as they should not be believed ---
    album('another record', { discs: [one], tracks: numbered(two) })
    for (const folder of [f => `${f} (Bonus Disc)`, f => `${f} CD2`]) {
      album('a disc the release has not got', { discs: [one], tracks: numbered(two), folder })
      album('the same, and no title', { discs: [one], tracks: numbered(two, title => ({ title: null, is: title })), folder })
    }
    for (const folder of [f => `${f}/CD2`, f => `${f} (Disc 2)`]) {
      const tags = { TPOS: '1' }
      album('tags say disc one', { discs: [one], tracks: numbered(two, () => ({ tags })), folder })
      album('the same, and no title', { discs: [one], tracks: numbered(two, title => ({ tags, title: null, is: title })), folder })
      album('tags say disc one of two', { discs: [one, two], tracks: numbered(two, () => ({ tags })), folder })
      album('the same, and no title', { discs: [one, two], tracks: numbered(two, title => ({ tags, title: null, is: title })), folder })
    }
    album('a hidden first track', { discs: [one], tracks: numbered(['Hidden Beginning', ...one]) })
    album('vinyl, second side', { discs: [one], tracks: one.slice(5).map((title, i) => ({ file: `B${i + 1}`, title, is: title })) })
    album('the same, and no title', { discs: [one], tracks: one.slice(5).map((title, i) => ({ file: `B${i + 1}`, is: title })) })
    const doubled = one.flatMap(t => [t, `${t} (Live)`])
    album('no number, and a live version', { discs: [doubled], tracks: numbered(doubled, title => ({ file: `x${title}` })) })
    album('no number, and only the other version', { discs: [one], tracks: one.map(t => ({ file: `x${t}`, title: `${t} (Live)` })) })
    const others = ['Part 1', 'Part 2', 'Part 3'].map(p => `${one[0]}, ${p}`)
    album('parts out of order', { discs: [others], tracks: numbered([others[1], others[2], others[0]]) })
    album('near misses', {
      discs: [['Intro', one[0], one[1], `${one[2]} (Live)`, 'Sunday Morning', 'Last Night', 'さくら', 'One', 'Part 2', `${one[3]} (Night Mix)`]],
      tracks: numbered(['Outro', `${one[0]} (Remix)`, `${one[1]} (Live)`, one[2], 'Monday Morning', 'Last Light', 'さくらんぼ', 'Two', 'Part 1', `${one[3]} (Day Mix)`]),
    })
  }
  const seed = cache => { for (const [name, metadata] of releases) for (const artist of ['The Examples', null]) cache.setBySearch(name, artist, { metadata, matchScore: 1 }) }
  return { files, answers, seed }
}

module.exports = { library }
