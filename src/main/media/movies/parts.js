const { parseMovieFolder } = require('./folder-name')
const { partOf, stemOf, sameWords, sidecarsFor } = require('../../../shared/sidecars.mjs')

// Loose files that are one film between them: `Heat (1995) cd1.avi` and
// `Heat (1995) cd2.avi`. They are filed together or not at all, because half a
// film in a folder of its own reads as the whole one.
//
// The names do not always settle it. "Part 1" before the year belongs to the
// title as often as not ("Deathly Hallows Part 1"), and "heat1" and "heat2"
// could be sequels. Those are reported and left alone, never guessed at.

// Plex reads no more than this many files as one film.
const MOST_PARTS = 8

const INCOMPLETE = 'one part of a film whose other parts are not all beside it'
const AMBIGUOUS = 'one film in parts or several films — the names do not say which'
const TOO_MANY = `one film in more parts than Plex can read as one (${MOST_PARTS})`

const fold = s => s.normalize('NFC').toLowerCase()
const keyOf = (before, after) => `${sameWords(before)}\0${sameWords(after)}`

// A part said some other way: "Part Two", "Side B", "heatcd1", "heat1", "fotr-a".
const LOOSE_PART_RE = /(?<![\p{L}\p{N}])(?:cd|dis[ck]|dvd|part|pt)[\s._-]*(?:i{1,3}|iv|v|one|two|three|four|five)(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])side[\s._-]?[ab](?![\p{L}\p{N}])|(?<=\p{L})cd[\s._-]?\d{1,2}(?!\p{N})|(?<=\p{L})\d$|(?<=\p{L})[\s._-]+[a-d]$/iu

// What one name says about being a part. `certain` is whether it can only mean
// that; `key` is the same for every part of one film.
function readPart(name) {
  const stem = stemOf(name)
  const part = partOf(stem)
  if (part) {
    const certain = part.base !== '' && (part.word !== 'part' || !!parseMovieFolder(part.before).year)
    return { ...part, certain, key: keyOf(part.before, part.after), id: String(part.n) }
  }
  const loose = stem.match(LOOSE_PART_RE)
  if (!loose) return null
  const before = stem.slice(0, loose.index)
  const after = stem.slice(loose.index + loose[0].length)
  return { certain: false, key: keyOf(before, after), id: fold(loose[0]) }
}

// "DVD5" and "DVD9" are what a disc holds far more often than which disc it is.
const isDiscSize = part => part.word === 'dvd' && (part.n === 5 || part.n === 9)

// What the names sharing a key come to: `names` in order when they are one
// whole film, a `reason` to leave them alone, or null for plain films.
function judge(group) {
  // A DVD5 and a DVD9 of one film are two rips of it.
  if (group.every(g => isDiscSize(g.part))) return null
  const certain = group.every(g => g.part.certain)
  if (new Set(group.map(g => g.part.id)).size === 1) {
    return certain ? { reason: INCOMPLETE } : null
  }
  if (!certain) return { reason: AMBIGUOUS }
  const sorted = [...group].sort((a, b) => a.part.n - b.part.n)
  const whole = sorted.every((g, i) => g.part.n === i + 1 && (g.part.total ?? sorted.length) === sorted.length)
  if (!whole) return { reason: INCOMPLETE }
  return sorted.length > MOST_PARTS ? { reason: TOO_MANY } : { names: sorted.map(g => g.name) }
}

// Which of these video files are parts, by name. One that is not in the map is
// a film by itself.
function partsAmong(names) {
  const groups = new Map()
  for (const name of names) {
    const part = readPart(name)
    if (part) groups.set(part.key, [...(groups.get(part.key) ?? []), { name, part }])
  }
  const out = new Map()
  for (const group of groups.values()) {
    const verdict = judge(group)
    if (verdict) for (const { name } of group) out.set(name, verdict)
  }
  return out
}

// Everything that travels with a film's first part: the other parts, what
// follows each of them, and what is named for the film as a whole — unless a
// whole copy of the film is there too, and that is its own.
function companionsOfParts(parts, entries, names) {
  const bases = [...new Set(parts.map(name => partOf(stemOf(name)).base))]
  const stems = new Set(names.map(name => fold(stemOf(name))))
  return [...new Set([
    ...parts.slice(1),
    ...parts.flatMap(name => sidecarsFor(name, entries, names)),
    // The extension only stops a dot inside a base being read as one.
    ...bases.filter(base => !stems.has(fold(base))).flatMap(base => sidecarsFor(`${base}.film`, entries, names)),
  ])].sort()
}

// Why a loose film must not be moved with only `sidecars` for company, or null.
// Asked of the disk just before a move: a scan stored before parts were kept
// together lists each as a film of its own, and a part can arrive after a scan.
function unaccountedParts(name, sidecars, names) {
  if (!readPart(name)) return null
  const verdict = partsAmong(names).get(name)
  if (!verdict) return null
  if (verdict.reason) return `${name} is ${verdict.reason}`
  const left = verdict.names.find(other => other !== name && !sidecars.includes(other))
  return left ? `${left} is another part of this film — re-scan before moving this` : null
}

module.exports = { partsAmong, companionsOfParts, unaccountedParts }
