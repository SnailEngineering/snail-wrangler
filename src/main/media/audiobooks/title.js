// How much of a book's title its folder is named with.
//
// Audible folds two things into a title with a colon, and nothing says which is
// which: "FREE: The Future of a Radical Price" is a title and what the book is
// about, and "STAR TREK: THE EUGENICS WARS, VOLUME #2" is a franchise and the
// title. Folder names stay short, so what follows is cut, unless something says
// that the book would lose its name or its number with it.

// Letters and digits only, in any script. An accent is dropped from a Latin letter,
// and is part of any other: "ば" is not "は".
const key = s => String(s ?? '').normalize('NFKD').toLowerCase()
  .replace(/(?<=\p{Script=Latin}\p{M}*)\p{M}/gu, '').replace(/[^\p{L}\p{N}\p{M}]/gu, '')

// The same title but for case, accents and punctuation. One of nothing else is
// compared as it is written.
const sameTitle = (a, b) => key(a) === key(b) && (key(a) !== '' || String(a ?? '').trim() === String(b ?? '').trim())

// Longer than any title, and than any folder's name can be. What is longer is not
// taken apart, which could take seconds.
const LONGEST = 1000

// --- the number of a volume -------------------------------------------------

const WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty']
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth']
const ROMAN = { i: 1, v: 5, x: 10 }

// "Book I" is one, and "The Book I Never Wrote" is not.
const DIGITS = '\\d+(?:\\.\\d+)?'
const NUMERAL = `(?:${DIGITS}|${WORDS.join('|')}|[ivx]+(?=\\s*(?:$|[^\\p{L}\\p{N}\\s]|of\\b)))`
// The languages of the stores a library can be set to, as far as they write it so.
const NOUN = '(?:(?:volumes?|vols?|books?|bks?|parts?|pts?|episodes?|eps?|numbers?|band|teil|folge|tome|livre|partie|tomo|libro|parte|volumen)\\.?|no\\.)'
const VOLUME = new RegExp(
  `(?<![\\p{L}\\p{N}])${NOUN}\\s*(?:no\\.|number|#)?\\s*(?<from>${NUMERAL})(?:\\s*(?:[-–—&]|to|and)\\s*(?<to>${NUMERAL}))?(?![\\p{L}\\p{N}])` +
  `|#\\s*(?<hash>${DIGITS})` +
  `|(?<![\\p{L}\\p{N}])(?<nth>${ORDINALS.join('|')}|\\d+(?:st|nd|rd|th))\\s+(?:volume|book|part|episode)(?![\\p{L}\\p{N}])`,
  'giu'
)
// With no word beside it, a number is one where it is all there is, or set apart at
// the end: "World War 2" is not a volume.
const BARE = new RegExp(`^(?<all>${NUMERAL})[^\\p{L}\\p{N}]*$|[,(]\\s*(?<last>\\d{1,3})\\)?$`, 'iu')

function numberOf(numeral) {
  const s = numeral.toLowerCase()
  if (/^\d/.test(s)) return parseFloat(s)
  const word = Math.max(WORDS.indexOf(s), ORDINALS.indexOf(s))
  if (word >= 0) return word + 1
  return [...s].reduce((sum, c, i) => sum + (ROMAN[c] < (ROMAN[s[i + 1]] ?? 0) ? -ROMAN[c] : ROMAN[c]), 0)
}

// Every volume number in a text, and the text without them.
function volumesIn(text) {
  let found = [...text.matchAll(VOLUME)]
  if (found.length === 0) found = [text.match(BARE)].filter(Boolean)
  const numbers = found.map(({ groups: g }) => {
    const from = numberOf(g.from ?? g.hash ?? g.nth ?? g.all ?? g.last)
    return g.to ? `${from}-${numberOf(g.to)}` : String(from)
  })
  const rest = found.reduceRight((left, m) => left.slice(0, m.index) + left.slice(m.index + m[0].length), text)
  return { numbers, rest, opens: found.length > 0 && /^[^\p{L}\p{N}]*(?:the\s+)?$/iu.test(text.slice(0, found[0].index)) }
}

// A position as `volumesIn` writes one. "1-3" is a set of three, and not the first.
function placeOf(position) {
  const m = String(position ?? '').trim().match(/^(\d+(?:\.\d+)?)(?:\s*[-–—]\s*(\d+(?:\.\d+)?))?$/)
  return m && [m[1], m[2]].filter(Boolean).map(n => String(parseFloat(n))).join('-')
}

// --- the series ---------------------------------------------------------------

// "The Skyward Series" and "A Skyward Novel" are Skyward.
const bare = name => String(name).replace(/^[^\p{L}\p{N}]*(?:of|in)\s+/iu, '').replace(/^[^\p{L}\p{N}]*(?:the|an?)\s+/iu, '')
  .replace(/\s+(?:series|saga|trilogy|chronicles|cycle|novels?|novella|books|mystery|thriller|romance|adventure)\W*$/i, '')

// Whether a text is a series' name or one part of it: "Star Wars" is a part of
// "Star Wars: The Thrawn Trilogy - Legends".
function inSeries(text, series) {
  const named = key(bare(text))
  if (!named || !series || series.length > LONGEST) return null
  const whole = String(series).replace(/\s*\([^)]*\)?/g, ' ').trim()
  if (named === key(bare(whole))) return 'whole'
  return whole.split(/\s*:\s*|\s+[-–—]\s+/).some(part => named === key(bare(part))) ? 'part' : null
}

// --- what is said of any book, and names none ------------------------------------

const GENRE = 'novels?|novella|memoir|thriller|mystery|romance|adventure|fantasy|epic|saga|short story'
// What a genre is qualified by, and what a blurb calls it.
const KIND = 'litrpg|gamelit|cultivation|xianxia|wuxia|isekai|progression|dungeon|core|epic|fantasy|science|fiction|sci-fi|space|opera|superhero|' +
  'supernatural|paranormal|urban|dark|gothic|horror|noir|romance|romantic|steamy|contemporary|historical|regency|western|military|spy|political|' +
  'legal|medical|psychological|domestic|crime|murder|mystery|detective|police|suspense|cozy|cosy|action|(?:post-?)?apocalyptic|dystopian|' +
  'young|adult|small|town|small-town|slow|burn|slow-burn|new|standalone|short'
const PRAISE = 'gripping|addictive|unputdownable|twisty|compelling|chilling|breathtaking|spellbinding|unmissable|unforgettable|heartwarming|' +
  'heart-?breaking|feel-good|laugh-out-loud|must-read|(?:heart|pulse)-?(?:stopping|pounding)|page-?turning|nail-?biting|jaw-?dropping'
const OPENS = '^[^\\p{L}\\p{N}]*'
const CLOSES = '[^\\p{L}\\p{N}]*$'

const IDLE = [
  `${OPENS}(?:(?:un)?abridged|.*\\bbest[\\s-]?sell(?:er|ing)\\b.*|.*\\bedition)?${CLOSES}`,
  `${OPENS}an?\\s+(?:(?:${KIND})[\\s,/-]+)*(?:${GENRE})(?:\\s+of\\s+(?:suspense|horror|terror))?${CLOSES}`,
  `${OPENS}(?=.*\\b(?:${PRAISE})\\b).*\\b(?:${GENRE}|page-?turner)\\b.*$`,
  `${OPENS}(?:now|soon to be)\\s+an?\\s+(?=.*\\b(?:major|hit|netflix|hbo|hulu|apple|amazon|prime|disney|bbc|itv|tv|television|motion)\\b).*\\b(?:series|film|movie|picture|show|drama)${CLOSES}`,
  `${OPENS}(?:eine?|une?|una|uno)\\s+(?:\\p{L}*roman|krimi|thriller|romanzo|novela)${CLOSES}`,
].map(source => new RegExp(source, 'iu'))
const idle = text => IDLE.some(re => re.test(text))

// The same, and as easily a title: "Roman" is somebody's name, and "A Winter Romance"
// may be a book. Believed only of a first book, which is the one that can have the
// name of its series to itself.
const GENRE_ALONE = new RegExp(`${OPENS}(?:\\p{L}*roman|krimi|thriller|romanzo|novela|novel)${CLOSES}`, 'iu')
const SOME_GENRE = new RegExp(`${OPENS}an?\\s+(?:[^\\s:]+\\s+){0,5}(?:${GENRE})${CLOSES}`, 'iu')

// "The #1 New York Times bestseller" is not a volume.
const RANK = /(?<!(?:books?|volume|vol\.?|part|episode)\s*)(?:#|\bnumber\s|\bno\.)\s*(?:1|one)\b(?=[^,:;]*\bbest[\s-]?sell)/giu

// --- the cut ------------------------------------------------------------------

// Where a title could be cut: at the subtitle, where the provider has told it
// apart, or else at the first colon, which is a guess. The colon needs text on
// either side, so "1984: " or ": Part 2" alone cannot swallow the whole title.
//
// A title somebody typed is the one they want.
function cutOf({ title: full, subtitle: said, titleTyped } = {}) {
  const title = String(full ?? '').trim()
  if (titleTyped || title.length > LONGEST) return null
  const subtitle = String(said ?? '').trim()
  const at = subtitle ? title.toLowerCase().lastIndexOf(subtitle.toLowerCase()) : -1
  // Set apart, or it is only a word the title ends with: "Return to Dune", "Dune".
  if (at > 0 && /[:;,([—–]\s*$|\s-\s*$/.test(title.slice(0, at))) {
    const head = title.slice(0, at).replace(/[\s:;,([—–-]+$/, '').trim()
    if (head) return { head, tail: title.slice(at), guess: false }
  }
  const split = title.match(/^(.+?):\s+(\S.*)$/s)
  return split && { head: split[1].trim(), tail: split[2], guess: true }
}

// Whether a folder's name has the words of what would be cut, by itself or run
// together. Half of them will do: these are the names that came to harm.
function carries(name, { head, tail }) {
  const has = key(name).replace(key(head), '')
  const words = [...new Set(tail.split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 4).map(key))]
  if (words.length === 0) return !!key(tail) && has.startsWith(key(tail))
  return words.filter(word => has.includes(word)).length * 2 >= words.length
}

// "Book Three of the Stormlight Archive", under a title that is not in it: more
// likely said of the series than part of the book's name.
const ofAnother = (head, rest) => /^\W*of\s+[^:]+$/i.test(rest) && !OF_SO_MANY.test(rest) && !key(rest).includes(key(head))
const OF_SO_MANY = new RegExp(`^\\W*of\\s+${NUMERAL}(?![\\p{L}\\p{N}])`, 'iu')

// Whether the book would lose its own name, or the number that tells it from the
// next volume, with what follows the cut. A number is spare only where the folder
// states it anyway, as the position in the series.
//
// A folder that is cut so already is `filed`, and may well be right: it is called
// wrong only where a volume number is gone from it.
function losesByCutting({ head, tail, guess }, { seriesName, seriesPosition }, { name, numbered }) {
  const { numbers, rest, opens } = volumesIn(tail.replace(RANK, ''))
  const filed = !!name && sameTitle(name, head)
  if (numbers.length === 0 && filed) return false

  const parts = rest.split(/[:()]/)
  const place = placeOf(seriesPosition)
  const franchise = inSeries(head, seriesName)
  if (numbers.length === 0 && parts.every(idle)) return false
  if (franchise === 'part') return true

  const ofItsSeries = !!inSeries(rest, seriesName) || parts.some(part => inSeries(part, seriesName))
  const spare = !!inSeries(rest, seriesName) || parts.every(part => idle(part) || inSeries(part, seriesName))
  if (numbers.length > 0) {
    const ofSeries = opens && /\bbook\b/i.test(tail) && ofAnother(head, rest)
    const stated = (numbered || filed) && numbers.every(number => number === place)
    if (!stated) return !!franchise || !(filed ? ofSeries || (ofItsSeries && spare) : ofSeries && !guess)
    if (spare) return false
    return opens ? !!franchise && !ofSeries : true
  }
  if (spare) return false
  if (guess && !!name && carries(name, { head, tail })) return true
  if (!franchise) return false
  return !((!place || place === '1') && GENRE_ALONE.test(tail)) && !(place === '1' && SOME_GENRE.test(tail))
}

// The title a folder is given. `name` is the title the folder has now, where there
// is one, and `numbered` whether the layout writes the position in the series.
function shortTitle(metadata, { name = null, numbered = true } = {}) {
  const title = String(metadata?.title ?? '').trim()
  const cut = cutOf(metadata ?? {})
  return cut && !losesByCutting(cut, metadata, { name, numbered }) ? cut.head : title
}

// Titles a folder may already be using without it counting as wrong. Both the
// short form and the full official one are legitimate, so a folder matching
// either is left alone rather than renamed to the other — the point is to fix
// bad names, not to churn good ones.
function acceptableTitles(metadata, given) {
  return [shortTitle(metadata, given), String(metadata?.title ?? '').trim()].filter(Boolean)
}

// A book about the book.
const ABOUT = /\b(?:study guide|guide to|summary|companion|workbook|analysis|explained|making of)\b/i

// Whether a name is the title of a record and nothing less: the whole of it, or as much
// as a folder is given. One that only begins like it may be another book, and so may one
// with the number of another volume.
function isTitled(name, metadata) {
  const { subtitle, seriesPosition } = metadata
  const title = String(metadata.title ?? '')
  const said = s => key(String(s).replace(/\((?:un)?abridged\)/gi, ' ').replace(/\b0+(?=\d)/g, '').replace(/^\s*(?:the|an?)\s+/i, ''))
  const short = shortTitle(metadata)
  // The name of a series by itself is its first book, if it is one of them.
  const ofSeries = inSeries(short, metadata.seriesName) === 'whole' && placeOf(seriesPosition) !== '1'
  const about = ABOUT.test(`${title} ${subtitle ?? ''}`) && !ABOUT.test(String(name ?? ''))
  if (about) return false
  const whole = [title, ...(ofSeries ? [] : [short]), ...(subtitle ? [`${title} ${subtitle}`] : [])]
  const known = new Set(whole.map(said).filter(Boolean))
  const text = String(name ?? '')
  if (text.length > LONGEST || title.length > LONGEST) return false
  if (known.has(said(text))) return true
  // "Lamplight, Book 2" for the second of its series, which is called only "Lamplight".
  const { numbers, rest } = volumesIn(text)
  return numbers.length > 0 && numbers.every(number => number === placeOf(seriesPosition)) && known.has(said(rest))
}

module.exports = { isTitled, placeOf, shortTitle, acceptableTitles, cutOf, sameTitle, key, volumesIn, idle }
