const { dice } = require('../../match')
const { parseBookFolder } = require('./folder-name')
const { sameAsin } = require('./asin')
const { key, volumesIn, idle } = require('./title')

// Whether the ASIN in a folder's name is another book's.
//
// An ASIN that is found is believed, and it may have been pasted into the wrong folder.
// The match stays, being what the folder says it is, and a person looks at it. Only
// where the two titles have next to nothing in common: folders are named in every way
// there is, and most that do not have the record's title are still that book.

const NOTHING_IN_COMMON = 0.2

// What is called so says nothing of which book it is.
const NO_TITLE = new Set(('the my new old a an of and audio audiobook audiobooks book books folder folders untitled unknown title titles album author artist ' +
  'cd cds dvd disc discs disk disks mp3 m4b m4a aac ogg opus flac wav complete full retail release releases track tracks chapter chapters part parts file files ' +
  'copy copies download downloads converted ripped rip import imported misc various other temp tmp test no number').split(' '))
const saysNothing = name => name.toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u).every(word => NO_TITLE.has(word) || !word.replace(/\p{N}/gu, '') || NO_TITLE.has(word.replace(/\p{N}/gu, '')))

function realTitle(name) {
  const plain = String(name ?? '').replace(/[[({][^\])}]*[\])}]/g, ' ').replace(/_ep\d+$/i, '').replace(/[._]+/g, ' ').trim()
  const { rest } = volumesIn(plain)
  const letters = key(rest).replace(/\p{N}/gu, '')
  // One sign may be a word where words are not spelt.
  const enough = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(letters) ? 1 : 3
  return letters.length < enough || idle(rest) || saysNothing(rest) ? null : plain
}

const alike = (a, b) => {
  const [x, y] = [key(a), key(b)]
  return !!x && !!y && (x.startsWith(y) || y.startsWith(x) || dice(x, y) >= NOTHING_IN_COMMON)
}

// --- in another language --------------------------------------------------------

const SCRIPTS = ['Latin', 'Cyrillic', 'Greek', 'Arabic', 'Hebrew', 'Hangul', 'Devanagari', 'Thai'].map(name => new RegExp(`\\p{Script=${name}}`, 'gu'))
const SIGNS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu
// The one most of its letters are in.
const scriptOf = s => [...SCRIPTS, SIGNS].map((re, i) => [String(s).match(re)?.length ?? 0, i]).sort((a, b) => b[0] - a[0])[0][1]

// The small words that are of one language, and how its words end.
const SPEAKS = Object.entries({
  en: ['the of and to with for from his her my your you is are who how what when', 'ing|ness|tion of|ght'],
  de: ['der die das und ein eine einer eines den dem des im vom zum zur mit für auf ist nicht ich wie wir', 'ung|heit|keit|schaft|lich|isch|sch|chen'],
  fr: ['le les du et une des au aux dans pour sur qui je vous nous est la', 'eux|euse|ique|eau|aux|eur|oire'],
  es: ['el los las y del una por con para que la mi', 'ción|dad|ñ.*|illo|illa|miento'],
  it: ['il gli di della dello dei delle una che per nel sono la', 'zione|ità|etto|ezza|aggio'],
  pt: ['o os da do dos das uma com para não em', 'ção|dade|inho|ões'],
  nl: ['het een van op voor met niet ik en', 'lijk|heid|ij.*|tje'],
  sv: ['och en ett av som jag för med är på og af er', 'ningen|het|ande'],
  pl: ['w z na się i nie do', 'ość|ów|ski|nie'],
}).map(([id, [words, ends]]) => ({ id, words: new Set(words.split(' ')), ends: new RegExp(`(?:.{3,}(?:${ends}))$`, 'iu') }))

function languagesOf(title) {
  const words = String(title).toLowerCase().split(/[^\p{L}\p{M}]+/u).filter(Boolean)
  const said = SPEAKS.map(({ id, words: own, ends }) => [id, words.filter(w => own.has(w)).length * 2 + words.filter(w => ends.test(w)).length])
  const most = Math.max(...said.map(([, n]) => n))
  return most === 0 ? [] : said.filter(([, n]) => n === most).map(([id]) => id)
}

// Whether one of the two may be the other translated: written in other letters, or
// one of them plainly in a language that the other is not plainly in.
function mayBeTranslated(a, b) {
  if (scriptOf(a) !== scriptOf(b)) return true
  if (scriptOf(a) !== 0) return false
  const [x, y] = [languagesOf(a), languagesOf(b)]
  const accented = s => /[^\x00-\x7f]/.test(s.replace(/[\p{P}\p{S}]/gu, ''))
  const foreign = (l, s) => (l.length > 0 && !l.includes('en')) || (accented(s) && !l.includes('en'))
  if (!foreign(x, a) && !foreign(y, b)) return false
  return !x.some(id => y.includes(id))
}

// --- the author -------------------------------------------------------------------

const wordsOf = name => String(name).split(/[^\p{L}\p{M}]+/u).map(key).filter(word => word.length > 2)

// Whether the folder is another author's. Not where it cannot be told: with no folder of
// an author, or one in other letters.
function anotherAuthor({ segments = [], notInAuthorFolder }, authors) {
  if (segments.length < 2 || notInAuthorFolder || !(authors?.length > 0)) return false
  const [folder] = segments
  return authors.every(author => scriptOf(author) === scriptOf(folder) && key(author) !== key(folder) &&
    !wordsOf(author).some(word => wordsOf(folder).includes(word)) && dice(key(author), key(folder)) < 0.5)
}

// --- the two of them ----------------------------------------------------------------

// Whoever gave the ASIN, or typed the title, has settled it. An edit of anything else has
// said nothing of either.
function isAnotherBook(item, metadata) {
  if (metadata?.asinGiven || metadata?.titleTyped || !item.asin || !metadata || !sameAsin(item.asin, metadata.asin) || !metadata.title) return false
  const own = realTitle(parseBookFolder(item.folderName).title)
  if (!own || !realTitle(metadata.title)) return false
  const { title, subtitle, seriesName, authors = [] } = metadata
  // A folder may as well be named for the series, or for who wrote it.
  const said = [title, `${title} ${subtitle ?? ''}`, subtitle, seriesName, seriesName && `${seriesName} ${title}`, ...authors, ...authors.map(name => `${name} ${title}`)]
  if (said.some(text => text && alike(own, text))) return false
  return !mayBeTranslated(own, title) || anotherAuthor(item, authors)
}

module.exports = { isAnotherBook }
