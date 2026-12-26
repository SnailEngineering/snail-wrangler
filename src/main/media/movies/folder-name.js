// How a movie folder's name is read: `Inception (2010)`, and everything a
// real library actually contains instead.
//
const { VIDEO_EXTENSION_RE, unseparate, stripNoise, tidy } = require('../release-noise')
const { compact } = require('../../match')
const { partOf } = require('../../../shared/sidecars.mjs')

// Scene releases carry more punctuation than title —
// `The.Matrix.1999.2160p.UHD.BluRay.x265-TERMINAL` — and the parts that matter
// are the two at the front. Everything after the year is noise: resolution,
// source, codec, audio format, release group. It is stripped rather than
// searched on, because a provider tolerates a missing word far better than it
// tolerates "2160p UHD BluRay x265".

// Film starts in 1888 and a library can hold a title announced a few years
// out. Anything outside that is a number that merely looks like a year —
// which is what keeps "Blade Runner 2049" a title rather than a title and a
// year, and it is the only thing that can tell those apart without asking a
// provider.
const FIRST_FILM_YEAR = 1888
const YEARS_AHEAD = 5

// An id someone has already written into the name, in the shapes Plex,
// Jellyfin and Radarr each use.
const IMDB_RE = /[[{(]\s*(?:imdb(?:id)?[-=:\s]*)?(tt\d{6,10})\s*[\]})]/i
const TMDB_RE = /[[{(]\s*tmdb(?:id)?[-=:\s]*(\d{1,9})\s*[\]})]/i

// A cut of the film, which is part of what a folder is for — two cuts of one
// title are two folders, not a duplicate. Longest forms first so "extended
// edition" is not read as bare "extended". The labels are written the way a
// folder should carry them, because that is where they end up.
const EDITIONS = [
  ["Director's Cut", /\bdirectors?[''`]?s?\s+cut\b/i],
  ['Extended Edition', /\bextended\s+(?:edition|cut|version)\b/i],
  ['Extended', /\bextended\b/i],
  ['Final Cut', /\bfinal\s+cut\b/i],
  ['Theatrical Cut', /\btheatrical(?:\s+(?:cut|edition|version))?\b/i],
  ['Special Edition', /\bspecial\s+edition\b/i],
  ['Ultimate Edition', /\bultimate\s+(?:edition|cut)\b/i],
  ["Collector's Edition", /\bcollectors?[''`]?s?\s+edition\b/i],
  ['Anniversary Edition', /\b(?:\d+th\s+)?anniversary\s+edition\b/i],
  ['Criterion', /\bcriterion(?:\s+collection)?\b/i],
  ['Redux', /\bredux\b/i],
  ['Uncut', /\buncut\b/i],
  ['Unrated', /\bunrated\b/i],
  ['Remastered', /\bre-?mastered\b/i],
  ['IMAX', /\bimax\b/i],
]

// The cut spelt out the way Plex reads it. Whatever it says is the cut, listed
// above or not: a library has more of those than any list.
const EDITION_TAG_RE = /\{\s*edition-([^{}]*)\}/i

// The cut the way Jellyfin and Emby read it: "Heat (1995) - Snyder Cut". Behind a year
// in brackets, a dash and nothing else, it is kept as it is spelt, or a name this app
// gave would be read back as another. It has to say that it is a cut: what stands there
// may as well be the director or whoever released it.
const EDITION_WORD_RE = /\b(?:cut|edition|version|restoration|restored|workprint|colou?ri[sz]ed|black\s+(?:and|&)\s+white|open\s+matte)\b/i

function editionAfterDash(tail) {
  const said = tail.match(/^\s+-\s+(\S.*?)\s*$/)?.[1]
  if (!said || /[()[\]{}]/.test(said) || partOf(said) || tidy(stripNoise(said)) !== said) return null
  return EDITION_WORD_RE.test(said) || EDITIONS.some(([, re]) => re.test(said)) ? said : null
}

const currentYear = () => new Date().getFullYear()

function isYear(n) {
  const y = Number(n)
  return Number.isInteger(y) && y >= FIRST_FILM_YEAR && y <= currentYear() + YEARS_AHEAD
}

// The year, and where in the string it was found. A parenthesised year is
// definitive; a bare one is taken only when it is a real film year and not the
// first word, so "1917 (2019)" keeps its title and "2001 A Space Odyssey"
// keeps its.
function findYear(s) {
  let last = null
  for (const m of s.matchAll(/[([{]\s*(\d{4})\s*[)\]}]/g)) {
    if (isYear(m[1])) last = { year: m[1], at: m.index, length: m[0].length }
  }
  if (last) return last

  for (const m of s.matchAll(/(?:^|[\s.\-_])(\d{4})(?=$|[\s.\-_])/g)) {
    const at = m.index + m[0].length - 4
    if (at > 0 && isYear(m[1])) last = { year: m[1], at, length: 4 }
  }
  return last
}

// A release group is whatever follows the last hyphen once the noise is gone —
// "-SPARKS", "-TERMINAL". Three things keep this off real titles, because
// "Alien - Covenant", "Spider-Man" and "X-MEN" all have the same shape:
//
//   - it only runs when no year was found. A release group always sits behind
//     the year, so with one in hand the tail has already been thrown away
//   - the group must be written in capitals, the way scene groups are, which
//     leaves "Alien - Covenant" alone
//   - what remains has to still be more than one word, which leaves "X-MEN"
//     and "Spider-Man" alone
function stripReleaseGroup(s) {
  const stripped = s.replace(/(?<=\S)\s*-\s*[A-Z0-9]{2,15}\s*$/, '')
  if (stripped === s) return s
  return stripped.trim().split(/\s+/).length > 1 ? stripped : s
}

// Split "Inception (2010) Extended [1080p]" into the parts a proposal is built
// from. Everything is optional: a folder with nothing but a title parses to a
// title and nulls, which is a real arrangement rather than a failure.
//
// `whole` is there where a cut was read out of the title itself, which "Extended Stay"
// has in it without being one.
function parseMovieFolder(name) {
  const given = String(name ?? '').trim()
  let rest = given.replace(VIDEO_EXTENSION_RE, '')

  // Which disc a *file* is says nothing about the film. "Part 1" is left: it is
  // in the titles of films.
  if (rest !== given) {
    const part = partOf(rest)
    // Nor is a name that is only the marker left with no title at all.
    if (part && part.word !== 'part' && part.base) rest = part.base
  }

  const imdb = rest.match(IMDB_RE)
  const imdbId = imdb ? imdb[1].toLowerCase() : null
  if (imdb) rest = rest.replace(IMDB_RE, ' ')

  const tmdb = rest.match(TMDB_RE)
  const tmdbId = tmdb ? tmdb[1] : null
  if (tmdb) rest = rest.replace(TMDB_RE, ' ')

  const tagged = rest.match(EDITION_TAG_RE)
  if (tagged) rest = rest.replace(EDITION_TAG_RE, ' ')

  rest = unseparate(rest)

  const found = findYear(rest)
  const year = found?.year ?? null
  // Everything after the year is about the file, not the film. With no year to
  // split on, the whole name has to be sifted instead.
  //
  // Its dots are counted by themselves: what follows may be all spaces, and the folder
  // is named without it. With it, "Silent.River" would be kept and then read apart.
  let head = unseparate(found ? rest.slice(0, found.at) : rest)
  const tail = found ? rest.slice(found.at + found.length) : ''

  // The title with the cut still in it, where nothing but the words says that it is one.
  let whole = null
  // A bare year is a release's, and what is behind it is about the file.
  const dashed = !tagged && found && found.length > 4 ? editionAfterDash(tail) : null
  let edition = tagged?.[1].trim() || dashed || null
  const said = compact(edition)
  for (const [label, re] of EDITIONS) {
    // Beside one that is spelt out, only the same one again is not the title's.
    if ((tagged || dashed) && edition && compact(label) !== said) continue
    if (re.test(head) || re.test(tail)) {
      edition ??= label
      if (!tagged && !dashed && re.test(head)) whole = tidy(stripNoise(head))
      head = head.replace(re, ' ')
      break
    }
  }

  head = tidy(stripNoise(head))
  if (!found) head = stripReleaseGroup(head)
  head = tidy(head)

  return { title: head, year, edition, imdbId, tmdbId, ...(whole && head ? { whole } : {}) }
}

const sameText = (a, b) => (a ?? '') === (b ?? '')

// Which parts of two parsed names differ.
function compare(a, b) {
  return {
    year: !sameText(a.year, b.year),
    title: a.title !== b.title,
    edition: !sameText(a.edition, b.edition),
    id: !sameText(a.imdbId, b.imdbId) || !sameText(a.tmdbId, b.tmdbId),
  }
}

// The name parser as the shared diff consumes it.
const names = {
  parse: parseMovieFolder,
  compare,
  // The year is what a media server matches on. Two films share a title far
  // more often than anyone expects — there are three called "The Mummy" — so a
  // folder without one is genuinely ambiguous, while a differently-worded
  // title is a matter of taste.
  //
  // `name` is the core's: the folder is called something else and no parsed
  // part says why, which for a film means release noise —
  // "Inception.2010.1080p.BluRay.x264-SPARKS". That is not taste, it is the
  // whole reason the library needs tidying, so it counts as structural here
  // where an audiobook's title rewording does not.
  structural: ['year', 'name'],
  order: ['year', 'edition', 'id', 'title', 'files'],
  labels: {
    year: 'year',
    edition: 'edition',
    id: 'provider ID',
    title: 'title',
    files: 'file names',
    // The core's own, said the way a movie library would say it. `name` keeps
    // the core's plain wording: it covers release junk, but also an edition
    // moving from the title into {edition-…}, and "fixes release noise" would
    // be wrong about the second.
    location: 'the shelf it sits on',
  },
}

module.exports = {
  parseMovieFolder, compare, names, isYear,
  VIDEO_EXTENSION_RE, EDITIONS,
}
