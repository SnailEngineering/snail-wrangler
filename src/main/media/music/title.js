const { parseTrackName, SIDE_RE, stripExtension } = require('./track')
const { isLive, statedDisc } = require('./folder-name')

// Whether a file and the track it was matched to are the same song, by what each
// is called.
//
// One rule rests on this: a match whose title is not the file's own is never a
// safe one. A number is only as good as the record it was counted on, and a bonus
// disc, a hidden first track or the wrong pressing all put a file at a number that
// is another song's. The match may still be right, so it is shown; a person decides.
//
// So the question is not how alike two titles look. "Intro" and "Outro" look
// alike, and so do "Sunday Morning" and "Monday Morning". What is allowed for is
// what taggers are known to do to a title, and anything else is another title.

// Letters that have no accent to take off.
const LATIN = { ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i' }

// Letters and numbers of every script, a space where anything else was. An accent
// is left out of a Latin letter; a mark in any other script is part of the letter.
const spaced = s => String(s ?? '').replace(/[™℠®©]/g, '').normalize('NFKD').toLowerCase()
  .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1').normalize('NFC')
  .replace(/[øłđðþßæœı]/g, letter => LATIN[letter])
  .replace(/['’‘`´ʼ]/g, '').replace(/&/g, ' and ')
  .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()

const compact = s => spaced(s).replace(/ /g, '')

// The same but for case, accents and punctuation. One that is nothing but
// punctuation has only itself to be the same as.
function sameTitle(a, b) {
  if (compact(a) || compact(b)) return compact(a) === compact(b)
  return !!String(a ?? '').trim() && String(a).trim() === String(b ?? '').trim()
}

// --- the parts of a title -------------------------------------------------

const ROMAN = { i: '1', ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9', x: '10' }
const COUNTED = { one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10' }
const PART_RE = /^(?:part|pt|no|vol|volume|act)$/
const SMALL = new Set(['the', 'a', 'an', 'and', 'n', 'part', 'pt'])

// The words of a title, with "Pt. II" and "Part 2" made one.
function wordsOf(s) {
  const words = spaced(s).split(' ').filter(Boolean)
  return words.map((word, i) => {
    if (PART_RE.test(words[i - 1] ?? '')) return ROMAN[word] ?? COUNTED[word] ?? word.replace(/^0+(?=\d)/, '')
    // A lone "I" or "V" is a number at the end, and otherwise a word.
    return (word.length > 1 || (i > 0 && i === words.length - 1)) && ROMAN[word] ? ROMAN[word] : word.replace(/^0+(?=\d)/, '')
  })
}

// Who else is on it, wherever in the title that is said.
const GUEST_RE = /\s*(?:[[(]\s*(?:feat|ft|featuring)\b[^\])]*[\])]|\s(?:feat|ft|featuring)\b\.?\s[^[(]*)/gi

// What is said of a track beside its name: in brackets, or after a dash.
const ASIDE_RE = /[[(]([^\])]*)[\])]?|\s[-–—]\s+([^[(]*)/g

// Said of the file or the pressing, and not of the song.
const PRESSING_RE = /^(?:(?:(?:19|20)\d\d|digital(?:ly)?|24 bit|re ?master(?:ed)?|version|edition) ?)*re ?master(?:ed)?(?: (?:(?:19|20)\d\d|version|edition))*$|^(?:album|lp|original|explicit|clean)(?: version)?$|^bonus(?: track)?$|^explicit(?: content| lyrics)?$/

// Said of a recording: one song's other versions are other tracks, and the disc
// they are on is often numbered like the first.
const VERSION = new Set([
  'live', 'unplugged', 'concert', 'remix', 'remixed', 'rmx', 'mix', 'edit', 'dub', 'extended', 'version', 'acoustic', 'demo', 'instrumental',
  'karaoke', 'acapella', 'cappella', 'orchestral', 'mono', 'stereo', 'take', 'outtake', 'rehearsal', 'session', 'sessions', 'alternate', 'alternative',
  'early', 'rough', 'reprise', 'medley', 'cover', 'single', 'radio', 'intro', 'outro', 'interlude', 'prelude',
])

// `{ name, aside }`. A version the whole record is of goes without saying, and on
// half of all live albums only the tags say it: `record` is what the record is called.
function partsOf(title, record) {
  const asides = []
  const name = title.replace(GUEST_RE, ' ').replace(ASIDE_RE, (all, bracketed, dashed) => {
    // After a dash there may as well be another song's name.
    if (dashed && !PRESSING_RE.test(spaced(dashed)) && !/^from\b/i.test(dashed) && !wordsOf(dashed).some(word => VERSION.has(word))) return all
    asides.push(bracketed ?? dashed)
    return ' '
  })
  const given = new Set(wordsOf(record))
  const goesWithoutSaying = aside => {
    const versions = wordsOf(aside).filter(word => VERSION.has(word))
    return versions.length > 0 && versions.every(word => given.has(word) || (word === 'live' && isLive(record)))
  }
  const kept = asides.filter(aside => !PRESSING_RE.test(spaced(aside)) && !goesWithoutSaying(aside))
  // A title that is all brackets is its own name.
  return compact(name) ? { name, aside: kept.join(' ') } : { name: title, aside: '' }
}

// --- comparing them -------------------------------------------------------

// One slip in a word long enough to still be known by the rest: a letter doubled or
// not, a last "s" or "g", the "u" of "colour", and in a longer word a vowel left out or two
// letters swapped. Not any one letter: "Night" and "Light", "Flight" and "Fight".
function misspelt(a, b) {
  const [long, short] = a.length >= b.length ? [a, b] : [b, a]
  if (long.length < 6 || !/^[a-z]+$/.test(a + b) || long[0] !== short[0]) return false
  let i = 0
  while (i < short.length && long[i] === short[i]) i++
  if (long.length === short.length) {
    return long.length > 6 && long[i] === short[i + 1] && long[i + 1] === short[i] && long.slice(i + 2) === short.slice(i + 2)
  }
  if (long.length !== short.length + 1 || long.slice(i + 1) !== short.slice(i)) return false
  const [before, extra] = [long[i - 1], long[i]]
  return extra === before || (i === short.length && 'sg'.includes(extra)) || (before + extra === 'ou') ||
    (long.length > 6 && 'aeiou'.includes(extra))
}

function wordsAgree(a, b) {
  const weighed = s => {
    const words = wordsOf(s)
    const kept = words.filter(word => !SMALL.has(word))
    return kept.length > 0 ? kept : words
  }
  const [x, y] = [weighed(a), weighed(b)]
  if (x.length === 0 || y.length === 0) return false
  if (x.join('') === y.join('')) return true
  return x.length === y.length && x.every((word, i) => word === y[i] || misspelt(word, y[i]))
}

// What one title says beside the name and the other does not may be left out, but
// not which version or which part it is. Where it was played may, if both are live.
function asidesAgree(a, b) {
  const [x, y] = [wordsOf(a), wordsOf(b)]
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  if (short.join(' ') === 'live' && long[0] === 'live') return !long.slice(1).some(word => VERSION.has(word))
  if (x.length > 0 && y.length > 0) return wordsAgree(a, b)
  return ![...x, ...y].some(word => VERSION.has(word) || /\d/.test(word))
}

// An ID3v1 tag has room for thirty characters.
const cutShort = (own, title) => own.trim().length >= 28 && own.trim().length <= 30 && compact(title).startsWith(compact(own)) &&
  !partsOf(title, '').aside

function agrees(own, title, record) {
  if (sameTitle(own, title) || wordsAgree(own, title) || cutShort(own, title)) return true
  const [a, b] = [partsOf(own, record), partsOf(title, record)]
  return wordsAgree(a.name, b.name) && asidesAgree(a.aside, b.aside)
}

// --- one file and its match -----------------------------------------------

// "Track 07", "Untitled": there because something had to be.
const PLACEHOLDER_RE = /^(?:(?:audio ?)?track ?\d*|untitled(?: track)?(?: ?\d+)?|unknown(?: title| track)?)$/

const ownTitle = item => item.trackTitle || parseTrackName(item.folderName).title

// The title with who it is by, or its number, taken off the front.
function spellings(item, title, metadata) {
  const out = [title]
  const [first, ...rest] = title.split(/\s+[-–—]\s+/)
  if (rest.length > 0 && [metadata.artist, metadata.albumArtist].some(who => wordsAgree(first, who))) out.push(rest.join(' - '))
  for (const spelling of [...out]) {
    const m = /^(\d{1,3})[\s._-]+(?=\S)/.exec(spelling)
    if (m && metadata.track != null && Number(m[1]) === metadata.track) out.push(spelling.slice(m[0].length))
  }
  return out
}

// true, false, or null where one of the two has no title to go by.
function titleAgrees(item, metadata) {
  const own = ownTitle(item)
  if (!own || !metadata.title) return null
  if (sameTitle(own, metadata.title)) return true
  if (PLACEHOLDER_RE.test(spaced(own))) return null
  const record = `${metadata.album ?? ''} ${metadata.edition ?? ''}`
  return spellings(item, own, metadata).some(spelling => agrees(spelling, metadata.title, record))
}

// Whether where the file is, or what it is called, says it is on another disc than
// the match. All there is to go by where it has no title.
function placeDisagrees(item, metadata) {
  const stated = item.folderDisc ?? statedDisc(item.albumFolder)
  if (stated != null && stated !== (metadata.disc ?? 1)) return true
  // The second side of a record starts again from one. Its tags may still count on.
  const side = item.tags?.track == null && SIDE_RE.exec(stripExtension(item.folderName))
  return !!side && 'BDFH'.includes(side[1].toUpperCase())
}

module.exports = { titleAgrees, placeDisagrees, sameTitle, ownTitle }
