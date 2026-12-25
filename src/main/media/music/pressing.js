const { SIDE_RE, stripExtension } = require('./track')
const { parseAlbumFolder, stripNoise, EDITION_RE, ALBUM_DISC_RE } = require('./folder-name')

// Which pressing of a record a folder of files is.
//
// MusicBrainz has an entry for every pressing, and a search finds dozens that are
// all called the same. Their year, edition and track list end up in folder and file
// names, so one is chosen by what the files and their folder say, and never by the
// order they were listed in. Everything asked here is in a search result: telling
// them apart costs no request.

// --- what the files say ---------------------------------------------------

// How many tracks the record must have for these files to be on it: one number for
// each disc, the first being for files whose disc nobody said. Ten files of which
// the last is number fourteen need fourteen, and so do ten that say "of 14".
function tracksNeeded(tracks) {
  const discs = []
  for (const { disc, track, title, total, folderName } of tracks) {
    const at = discs[disc ?? 0] ??= { files: new Set(), numbers: [], totals: new Set() }
    // The same track twice, as FLAC and MP3, is one. "A1" and "B1" are two.
    const side = SIDE_RE.exec(stripExtension(folderName))?.[1]?.toUpperCase() ?? ''
    at.files.add(track != null ? `${side}${track}` : `?${(title || stripExtension(folderName)).toLowerCase()}`)
    if (track != null) at.numbers.push(track)
    at.totals.add(total ?? null)
  }

  let before = 0
  let through = false
  const needed = Array.from(discs, at => {
    if (!at) { before = 0; return 0 }
    const [low, high] = [Math.min(...at.numbers), Math.max(0, ...at.numbers)]
    // Disc two going on from where disc one stopped.
    const from = before > 0 && low === before + 1 ? before : 0
    if (from) through = true
    before = high
    const last = high - from
    // "101" is disc one, track one, and not the hundred and first.
    return last > 99 && last > at.files.size * 2 ? at.files.size : Math.max(at.files.size, last)
  })
  return needed.map((n, disc) => {
    const [total, ...others] = discs[disc]?.totals ?? []
    return !through && others.length === 0 && total > n ? total : n
  })
}

const sum = numbers => numbers.reduce((a, b) => a + b, 0)
const neededBy = item => item.album?.needed ?? []
const discsOf = item => Math.max(1, item.album?.discTotal ?? 1, neededBy(item).length - 1)

// Whether there are files of more discs than the record has.
const manyDiscs = (item, { discTotal }) => neededBy(item).length - 1 > (discTotal ?? 1)

// Whether a record of so many tracks has room for them all.
const hasRoom = (item, { trackTotal, discTotal }) =>
  (trackTotal == null || sum(neededBy(item)) <= trackTotal) && discsOf(item) <= (discTotal ?? 1)

// --- what the folder says -------------------------------------------------

const COUNTRIES = {
  JP: ['japan', 'japanese'], GB: ['uk', 'british'], US: ['us', 'usa', 'american'], DE: ['germany', 'german'], FR: ['france', 'french'],
  CA: ['canada', 'canadian'], AU: ['australia', 'australian'], NL: ['netherlands', 'dutch'], IT: ['italy', 'italian'], ES: ['spain', 'spanish'],
  BR: ['brazil', 'brazilian'], XE: ['europe', 'european'],
}
const SAYS_NOTHING = new Set(['edition', 'version', 'release', 'the', 'a', 'an', 'and', 'with'])

function wordsOf(edition) {
  const words = String(edition ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .map(word => (/^remaster/.test(word) ? 'remaster' : word))
  return new Set(words.filter(word => !SAYS_NOTHING.has(word)))
}

const editionIn = title => EDITION_RE.exec(title ?? '')?.[1] ?? null
const withoutEdition = title => {
  const plain = String(title ?? '').replace(EDITION_RE, ' ').replace(/\s+/g, ' ').trim()
  return plain || String(title ?? '')
}

// Everything the folder has in brackets, and what the tags have in the album's name.
function editionsSaid(item) {
  const bracketed = [...stripNoise(String(item.albumFolder ?? '')).matchAll(/[[(]([^\])]+)[\])]/g)].map(m => m[1].trim())
    .filter(said => !/^\d{4}$|^(?:cd|disc|disk)\b/i.test(said))
  return [...new Set([item.album?.edition, editionIn(item.album?.album), ...bracketed].filter(said => wordsOf(said).size > 0))]
}

const yearSaid = item => (item.albumFolder ? parseAlbumFolder(item.albumFolder).year : null)

const [SAME, ALIKE, SILENT, OTHER] = [0, 1, 2, 3]

// Its country is not in the pressing's own words, and may be in the folder's.
function compareEdition(said, release) {
  const own = wordsOf(`${release.edition ?? ''} ${editionIn(release.album) ?? ''}`)
  const country = COUNTRIES[release.country] ?? []
  const words = [...wordsOf(said)]
  const known = words.filter(word => own.has(word) || country.includes(word))
  const missing = [...own].filter(word => !words.includes(word))
  if (known.length === 0) return own.size > 0 ? OTHER : SILENT
  if (known.length === words.length) return missing.length === 0 ? SAME : ALIKE
  return missing.length === 0 || known.some(word => country.includes(word)) ? ALIKE : OTHER
}

// How the pressing's edition stands to what the folder says, and in which words if
// any one bracket says it. It is the same only when all of them together are:
// "(Deluxe Edition) [UK]" is the UK deluxe edition, and only like the other.
function editionOf(item, release) {
  let best = { rank: compareEdition('', release), said: null }
  for (const said of editionsSaid(item)) {
    const rank = compareEdition(said, release)
    if (rank < best.rank) best = { rank, said }
  }
  const together = compareEdition(editionsSaid(item).join(' '), release)
  return { rank: together === SAME ? SAME : Math.min(together, Math.max(best.rank, ALIKE)), said: best.said }
}

// How much of what the folder says of the edition the pressing does not answer to.
function unanswered(item, release) {
  const own = [...wordsOf(`${release.edition ?? ''} ${editionIn(release.album) ?? ''}`), ...(COUNTRIES[release.country] ?? [])]
  return [...wordsOf(editionsSaid(item).join(' '))].filter(word => !own.includes(word)).length
}

const covers = (words, others) => [...wordsOf(others)].every(word => wordsOf(words).has(word))

// What the record is called, in the folder's own words for the edition where they
// mean the same: "[Deluxe]" is not renamed for being a "deluxe edition". A release may
// have its edition in its title, "First Record (Deluxe Edition)", and is then not
// given it a second time.
//
// Whatever in the folder's name chose the pressing stays in it, or the next scan would
// choose another: a country stays beside an edition.
function named(item, release) {
  const { album, edition } = release
  const titled = editionIn(album)
  const said = editionsSaid(item)
  const country = said.find(words => compareEdition(words, { country: release.country }) <= ALIKE)
  const beside = text => [text, country && !covers(text, country) ? country : null].filter(Boolean).join(', ') || null
  const bestOf = (words, of) => words.map(w => [compareEdition(w, { edition: of }), w]).filter(([rank]) => rank <= ALIKE).sort((x, y) => x[0] - y[0])[0]?.[1]

  if (!titled) return { album, edition: beside(edition ? bestOf(said, edition) ?? edition : country ?? item.album?.edition) }

  const alike = covers(titled, edition)
  const folder = String(item.albumFolder ?? '')
  const at = folder.toLowerCase().indexOf(album.toLowerCase())
  if (at < 0 && alike) {
    const own = bestOf(said, titled)
    if (own) return { album: withoutEdition(album), edition: beside(own) }
  }
  // Written there as it is here, or not at all: what else is said is beside it.
  const rest = at < 0 ? said : editionsSaid({ albumFolder: `${folder.slice(0, at)} ${folder.slice(at + album.length)}` })
  return { album, edition: beside(bestOf(rest, edition ?? titled) ?? (alike ? rest.find(words => words === item.album?.edition || at >= 0) : edition)) }
}

// --- choosing -------------------------------------------------------------

// Room for all the files; for all but a stray or two; for far more than there are, as
// a box set has; and for too few, or not as many discs.
const [FITS, NEARLY, TOO_BIG, SHORT] = [0, 1, 2, 3]

// The tracks a pressing has where these files are, held against how many it needs.
function counted(item, pressing) {
  const needed = neededBy(item)
  if (sum(needed) === 0 || !pressing.trackTotal) return { fit: hasRoom(item, pressing) ? FITS : SHORT, apart: 0 }
  // Files of no known disc may be on any of them.
  const pairs = needed[0] > 0 ? [[sum(needed), pressing.trackTotal]]
    : needed.slice(1).map((n, i) => [n, pressing.counts[i] ?? 0]).filter(([n]) => n > 0)
  const wanted = sum(pairs.map(([n]) => n))
  const short = sum(pairs.map(([n, has]) => Math.max(0, n - has)))
  const room = short === 0 && discsOf(item) <= pressing.counts.length
  return {
    fit: room ? (wanted * 2 >= sum(pairs.map(([, has]) => has)) ? FITS : TOO_BIG) : short > 0 && short * 5 <= wanted ? NEARLY : SHORT,
    apart: sum(pairs.map(([n, has]) => Math.abs(has - n))),
  }
}

const inOrder = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  return 0
}

const yearRank = (said, year) => (!said || said === year ? 0 : year ? 2 : 1)

// Every word of a folder's name but its year, in no order.
const wordsIn = (folder, year) => [...wordsOf(stripNoise(String(folder ?? '')).replace(ALBUM_DISC_RE, ' ').replace(year ?? '', ' '))].sort().join(' ')

// The pressings of one record, the likeliest first. Every rule but the last can
// leave two level; the last, the id, cannot.
//
// A folder that says its year keeps its name if any pressing leaves it that. Many
// owners file a later pressing under the year of the first, and one with a few tracks
// more is no reason to rename it: those tracks keep the names they have. It is also
// what makes a folder filed for a pressing stay filed, since that one leaves it as it is.
function rankPressings(item, pressings) {
  const folderYear = yearSaid(item)
  const folder = wordsIn(item.albumFolder, folderYear)
  const judged = pressings.map(pressing => {
    const { rank } = editionOf(item, pressing)
    const { fit, apart } = counted(item, pressing)
    const { album, edition } = named(item, pressing)
    // One with no date of its own leaves the folder the year it has: see `yearFor`.
    const year = pressing.date ? pressing.year : null
    const inYear = !!folderYear && (year ?? folderYear) === folderYear
    const stays = inYear && wordsIn(`${album} ${edition ?? ''}`) === folder
    return {
      pressing,
      key: [
        stays ? 0 : inYear && rank <= SILENT ? 1 : 2,
        // Named by its folder, whatever its size.
        unanswered(item, pressing),
        rank === SAME ? FITS : fit,
        Math.min(rank, SILENT),
        inYear || !folderYear ? 0 : 1,
        rank,
        fit,
        apart,
        Math.abs(pressing.counts.length - discsOf(item)),
        yearRank(item.album?.year, year),
        // Asked by itself too, or it would count only once the folder had a year.
        year ? 0 : 1,
        pressing.status === 'Official' ? 0 : pressing.status ? 2 : 1,
        pressing.date ?? '9999',
        String(pressing.releaseId),
      ],
    }
  })
  return judged.sort((a, b) => inOrder(a.key, b.key)).map(j => j.pressing)
}

// The year a record is filed under. That of the pressing; and where that has no date of
// its own, the one the folder has, before the year its group first came out.
const yearFor = (item, release) => (release.undated ? yearSaid(item) : release.year) ?? release.year ?? yearSaid(item) ?? item.album?.year ?? null

// Whether a pressing picked by a version that took the first one listed may stand:
// nothing in the files or the folder's name speaks against it. Takes a release, or
// what was made of one for a track.
//
// Room is asked for whatever the folder's name says. The files that had none were
// filed from their tags, and are asked about again: with the rest left as they were,
// one album would be on two pressings.
function standsUnchallenged(item, release) {
  const year = yearSaid(item)
  return hasRoom(item, release) && editionOf(item, release).rank !== OTHER && (!year || !release.year || release.undated || year === release.year)
}

module.exports = { tracksNeeded, yearFor, manyDiscs, rankPressings, standsUnchallenged, hasRoom, named, withoutEdition }
