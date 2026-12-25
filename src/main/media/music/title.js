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
// A sharp or a flat is another key, and "No. 4" is "#4".
const spaced = s => String(s ?? '').replace(/[™℠®©]/g, '').normalize('NFKD').toLowerCase()
  .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1').normalize('NFC')
  .replace(/[øłđðþßæœı]/g, letter => LATIN[letter])
  .replace(/♯|(?<=(?:^|[^\p{L}\p{N}])[a-g])#/gu, ' sharp ').replace(/♭/g, ' flat ')
  .replace(/['’‘`´ʼ]/g, '').replace(/&/g, ' and ')
  .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().replace(/(?<=^| )no (?=\d)/g, '')

// Spaces come and go between words, but one between two numbers is what keeps
// "Op. 10 No. 1" from being "Op. 101".
const closeUp = s => s.replace(/(?<!\d) | (?!\d)/g, '')

const compact = s => closeUp(spaced(s))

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
const GUEST_RE = /\s*(?:[[(]\s*(?:feat|ft|featuring)\b[^\])]*[\])]|\s(?:feat|ft|featuring)\b\.?\s(?:(?!\s[-–—/]\s|,?\s(?:part|pt)\b)[^[(])*)/gi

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
  'bootleg', 'rework', 'reworked', 'refix', 'vip', 'mashup', 'flip', 'redux', 'remake', 'reimagined', 'rerecorded', 'club', 'vocal', 'cut', 'sped', 'slowed', 'alt', 'ver',
  // In other languages, as they are once their accents are off.
  'vivo', 'directo', 'direct', 'acustico', 'acustica', 'acoustique', 'akustik', 'konzert', 'remixe', 'maqueta', 'versao', 'versione', 'концерт', 'ремикс',
])
// And where words are not parted by spaces.

const VERSION_CJK_RE = /ライ[ブヴ]|ミックス|アコースティック|インスト|カラオケ|デモ|[バヴ]ァ?ージョン|라이브|리믹스|现场|現場|伴奏/
const isVersion = word => VERSION.has(word) || VERSION_CJK_RE.test(word)
const saysVersion = words => words.some(isVersion)

// A guest's name is nobody's business here, but what follows one may be the version
// or the part: "feat. Orla Live", "feat. Orla II".
const PART_SAID_RE = /\b(?:part|pt|no|vol|volume|act)\b\.?\s*[#\divx]|\s(?:ii|iii|iv|vi|vii|viii|ix)[\])]?\s*$/i
const withoutGuests = title => title.replace(GUEST_RE, all => (saysVersion(wordsOf(all)) || PART_SAID_RE.test(all) ? all : ' '))

// The name, and what is said beside it that is of the song.
function partsOf(title) {
  const asides = []
  const name = withoutGuests(title).replace(ASIDE_RE, (all, bracketed, dashed) => {
    // After a dash there may as well be another song's name.
    if (dashed && !PRESSING_RE.test(spaced(dashed)) && !/^from\b/i.test(dashed) && !saysVersion(wordsOf(dashed))) return all
    asides.push(bracketed ?? dashed)
    return ' '
  })
  // A title that is all brackets is its own name.
  if (!compact(name)) return { name: title, asides: [] }
  return { name, asides: asides.filter(aside => compact(aside) && !PRESSING_RE.test(spaced(aside))) }
}

// "Live, Part 2" and "Live 2" say more than where it was played.
const saysPart = aside => PART_SAID_RE.test(aside) || /^live \d{1,2}$/.test(spaced(aside))

// What is left of the asides without the version the whole record is of, which goes
// without saying: on half of all live albums only the tags say it. An aside with more
// in it, as whose remix it is, is kept; but where it was played may go too, if the
// other title says nothing at all.
function unsaid(asides, record, others) {
  const given = new Set(wordsOf(record))
  return asides.filter(aside => {
    const words = wordsOf(aside)
    const versions = words.filter(isVersion)
    if (versions.length === 0 || !versions.every(word => given.has(word) || (word === 'live' && isLive(record)))) return true
    if (words.every(word => isVersion(word) || ['en', 'dal', 'ao'].includes(word))) return false
    return others.length > 0 || versions.some(word => word !== 'live') || saysPart(aside)
  })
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
  if (closeUp(x.join(' ')) === closeUp(y.join(' '))) return true
  return x.length === y.length && x.every((word, i) => word === y[i] || misspelt(word, y[i]))
}

// What one title says beside the name and the other does not may be left out, but
// not which version or which part it is. Where it was played may, if both are live.
function asidesAgree(a, b) {
  const [short, long] = [a.join(' '), b.join(' ')].sort((x, y) => wordsOf(x).length - wordsOf(y).length)
  const [x, y] = [wordsOf(short), wordsOf(long)]
  if (x.join(' ') === 'live' && y[0] === 'live') return !saysVersion(y.slice(1)) && !saysPart(long)
  if (x.length > 0 && y.length > 0) return wordsAgree(short, long)
  return ![...x, ...y].some(word => isVersion(word) || /\d/.test(word))
}

// A title that ran out of room: an ID3v1 tag has thirty characters, and some
// programs end theirs with dots. Not where a number or a version was cut, or may
// have been cut in two.
function cutShort(own, title) {
  const dotted = /(?:\.{3}|…)\s*$/.test(own)
  const kept = compact(own)
  if (dotted ? kept.length < 15 : own.trim().length < 28 || own.trim().length > 30) return false
  if (!compact(title).startsWith(kept) || partsOf(title).asides.length > 0) return false
  if (PART_RE.test(spaced(own).split(' ').at(-2) ?? '')) return false
  // From the word it stops in, or just after.
  const plain = spaced(title).split(' ')
  let [at, length] = [0, 0]
  while (at < plain.length && length + plain[at].length < kept.length) length += plain[at++].length
  return !wordsOf(title).slice(at).some(word => isVersion(word) || /\d/.test(word))
}

function agrees(own, title, record) {
  if (sameTitle(own, title) || wordsAgree(own, title) || cutShort(own, title)) return true
  const [a, b] = [partsOf(own), partsOf(title)]
  return wordsAgree(a.name, b.name) &&
    (asidesAgree(a.asides, b.asides) || asidesAgree(unsaid(a.asides, record, b.asides), unsaid(b.asides, record, a.asides)))
}

// --- one file and its match -----------------------------------------------

// "Track 07", "Untitled": there because something had to be.
const PLACEHOLDER_RE = /^(?:(?:audio ?)?track ?\d*|untitled(?: track)?(?: ?\d+)?|unknown(?: title| track)?)$/

// What a web page or a file name left in the tag is no part of the title.
const ENTITIES = { amp: '&', quot: '"', apos: "'", '#39': "'", '#039': "'" }
const cleaned = title => title.replace(/&(amp|quot|apos|#0?39);/gi, (_, name) => ENTITIES[name.toLowerCase()])
  .replace(/(?<=\S)\.(?:mp3|flac|m4a|ogg|opus|wav|aac|wma)$/i, '')

const ownTitle = item => cleaned(item.trackTitle || parseTrackName(item.folderName).title || '')

// A placeholder may still say which one it is, and then it has to be this one.
function otherNumber(own, metadata) {
  const numberIn = title => (PLACEHOLDER_RE.test(spaced(title)) ? /\d+$/.exec(spaced(title))?.[0] : null)
  const [mine, theirs] = [numberIn(own), numberIn(metadata.title) ?? metadata.countedAs ?? metadata.track]
  return mine != null && theirs != null && Number(mine) !== Number(theirs)
}

// The title with who it is by, or its number, taken off the front.
function spellings(item, title, metadata) {
  const out = [title]
  const [first, ...rest] = title.split(/\s+[-–—]\s+/)
  if (rest.length > 0 && [metadata.artist, metadata.albumArtist].some(who => wordsAgree(first, who))) out.push(rest.join(' - '))
  for (const spelling of [...out]) {
    const m = /^(\d{1,3})[\s._-]+(?=\S)/.exec(spelling)
    if (m && metadata.track != null && Number(m[1]) === (metadata.countedAs ?? metadata.track)) out.push(spelling.slice(m[0].length))
  }
  return out
}

// true, false, or null where one of the two has no title to go by.
function titleAgrees(item, metadata) {
  const own = ownTitle(item)
  if (!own || !metadata.title) return null
  if (sameTitle(own, metadata.title)) return true
  if (PLACEHOLDER_RE.test(spaced(own))) return otherNumber(own, metadata) ? false : null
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
