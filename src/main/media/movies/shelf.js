const path = require('path')
const { parseMovieFolder } = require('./folder-name')
const { compact } = require('../../match')

// Whether a folder of video files is a shelf of separate films or one film
// kept in several files: `Action/` holding Heat and Ronin, against a film in
// two parts, in two resolutions, or with a making-of beside it.
//
// The two mistakes do not cost the same. A shelf taken for a film is proposed
// as one wrong match; a film taken for a shelf stops being an item at all, and
// with loose films being filed its files are pulled apart. So a folder is one
// film unless its files clearly say otherwise.

// "cd1", "Part 2", "Disc II", "1 of 2", "Side B". `cd` alone may be run onto
// the word before it, as in "heatcd1". A bare trailing number is not a part:
// "Alien 3" is a film.
const PART_RE = /(?:\b(?:dis[ck]|dvd|part|pt)|cd)[\s._-]*(?:\d{1,2}|i{1,3}|iv|v|one|two|three|four|five)\b|\b\d\s?of\s?\d\b|\bside\s?[ab]\b/gi

// The same, with no word to say so: "heat1" and "heat2", "fotr-a" and
// "fotr-b". A number counts only when run onto the word: "Jaws 2" is a film.
const SPLIT_RE = /^(.*\p{L})(?:\s?[a-d]|\d)$/u

// A video beside a film that is about it, or an episode. Neither is evidence of
// a second film.
const BESIDE_RE = /^making of\b|\b(?:s\d{1,2}\s?e\d{1,3}\b.*|behind\s?the\s?scenes|featurettes?|deleted(?:\s?scenes?)?|bonus|extras?)$/i

// What a ripper calls a file it knows nothing about: "title00", "B1_t00",
// "VTS_01_1", "02". With a year beside it, a number is a title: "1917 (2019)".
const NUMBERED_RE = /^(?:(?:(?:title|track|chapter|video|movie|film|vts)\d*|[a-z]?\d+|[a-z])(?: |$))+$/

// A folder that says it holds several: "Die Hard Collection" is not Die Hard.
const COLLECTION_RE = /\b(?:collection|trilogy|quadrilogy|anthology|saga|box\s?set|movies|films)$/i

// The streams of a disc copied out of its folder: `VTS_01_1.VOB`, `00001.m2ts`.
const DISC_STREAMS = new Set(['.vob', '.m2ts'])

const words = s => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim()} `

// The film a file names, or null when it names none.
function filmIn(name) {
  if (DISC_STREAMS.has(path.extname(name).toLowerCase())) return null
  const { title, year } = parseMovieFolder(name)
  const text = words(title.replace(PART_RE, ' ')).trim()
  if (!text || BESIDE_RE.test(text) || (!year && NUMBERED_RE.test(text))) return null
  return { title: text, year }
}

// Whether the titles are one title with only a part's letter or number after it.
function areParts(titles) {
  const stems = titles.map(t => t.match(SPLIT_RE)?.[1])
  return stems.every(stem => stem && stem === stems[0])
}

// Whether the folder's title is the file's, or one opens with or contains the
// other: "Star Wars" and "Star Wars Episode IV", "The Matrix" and "matrix".
function sameWork(folder, film) {
  const [a, b] = [words(folder), words(film)]
  return a.includes(b) || b.startsWith(a) || (compact(a) !== '' && compact(a) === compact(b))
}

// Whether a file in the folder is named for the film the folder is.
function isNamedForFilm(folderName, fileNames) {
  const { title } = parseMovieFolder(folderName)
  return compact(title) !== '' && fileNames.map(filmIn).some(f => f && sameWork(title, f.title))
}

const isCollection = folderName => COLLECTION_RE.test(parseMovieFolder(folderName).title)

function isShelfOfFilms(folderName, fileNames) {
  const films = fileNames.map(filmIn).filter(Boolean)
  const distinct = key => new Set(films.map(key).filter(Boolean)).size
  if (distinct(f => f.title) < 2 && distinct(f => f.year) < 2) return false
  if (distinct(f => f.year) === 0 && areParts(films.map(f => f.title))) return false

  const folder = parseMovieFolder(folderName)
  if (folder.imdbId || folder.tmdbId) return false
  const named = folder.title !== '' && !COLLECTION_RE.test(folder.title) &&
    films.some(f => sameWork(folder.title, f.title))
  const dated = distinct(f => f.year && `${f.title} ${f.year}`)

  // The folder is named as a film is. Only several dated films that are none
  // of them this one say otherwise: `Movies (2019)/`.
  if (folder.year) return dated > 1 && !named
  // Two dated films cannot be one, whatever the folder is called: `Dune/`
  // holding 1984's and 2021's.
  return dated > 1 || !named
}

module.exports = { isShelfOfFilms, isNamedForFilm, isCollection }
