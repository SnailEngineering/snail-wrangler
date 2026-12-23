const path = require('path')
const { parseMovieFolder } = require('./folder-name')
const { isShelfOfFilms, isNamedForFilm, isCollection } = require('./shelf')
const { compact } = require('../../match')
const { partOf } = require('../../../shared/sidecars.mjs')
const { DISC_RIP_RE, videoFiles, contentDirs } = require('../video')

// A film kept with each of its discs in a folder of its own:
//
//   Heat (1995)/CD1/heat.avi
//   Heat (1995)/CD2/heat.avi
//
// `Heat (1995)` is the film. It moves as a folder, so nothing inside it is
// renamed, and a missing disc does not matter: whatever is there stays together.
//
// `Action/CD1` and `Action/CD2` holding Heat and Ronin have the same shape and
// are two films, so the names inside are asked, as they are for a folder of
// loose files (see `shelf.js`).

const UNREADABLE = 'a folder in it could not be read, so it may be one film in several discs'

const dirsOf = entries => (entries ?? []).filter(e => e.isDirectory() && !e.name.startsWith('.'))

// "CD1", "Disc 2", "1 of 2", or the same after the film's own name: "Heat CD1".
// "Part 1" is in the titles of films, so it counts only under a folder with a year.
function isDiscFolder(name, film) {
  const part = partOf(name)
  if (!part || compact(part.after)) return false
  if (part.word === 'part' && !film.year) return false
  const before = compact(parseMovieFolder(part.before).title)
  return !compact(part.before) || (before !== '' && before === compact(film.title))
}

// "Heat CD1": the folder is named for the film above it, which is what ties a
// disc to it when nothing else does.
const carriesName = child => !!compact(partOf(child).before)

// Discs dated differently from one another belong to different films.
function datedApart(discNames) {
  const years = discNames.map(name => parseMovieFolder(partOf(name).before).year).filter(Boolean)
  return new Set(years).size > 1
}

// The folders whose contents decide it. None when no folder here is a disc,
// which is nearly always, and then nothing more is read.
function discCandidates(dir, entries) {
  const film = parseMovieFolder(path.basename(dir))
  const dirs = contentDirs(dirsOf(entries)).map(d => d.name)
  return dirs.some(name => isDiscFolder(name, film)) ? dirs : []
}

// The verdict on a folder holding disc folders, or null when it is not one film.
// `listing` answers a candidate's entries, or null for one that cannot be read.
function filmInDiscs(dir, entries, listing) {
  const name = path.basename(dir)
  const film = parseMovieFolder(name)
  const files = videoFiles(entries).map(e => e.name)
  const discs = []
  let ripped = false
  let unreadable = false
  let unreadableDisc = false

  for (const child of discCandidates(dir, entries)) {
    const inside = listing(child)
    if (!inside) {
      unreadable = true
      unreadableDisc ||= isDiscFolder(child, film)
      continue
    }
    // Something deeper may be a film of its own.
    if (contentDirs(dirsOf(inside)).length > 0) return null
    const films = videoFiles(inside)
    const rip = dirsOf(inside).some(d => DISC_RIP_RE.test(d.name))
    if (films.length === 0 && !rip) continue
    if (!isDiscFolder(child, film)) return null
    discs.push(child)
    ripped ||= rip
    files.push(...films.map(e => e.name))
  }

  if (discs.length === 0 && !unreadableDisc) return null
  if (datedApart(discs)) return null
  const known = !!(film.year || film.imdbId || film.tmdbId)
  if (!known && isCollection(name)) return null
  if (isShelfOfFilms(name, files)) return null
  if (discs.length === 1 && !unreadable) {
    const [only] = discs
    // A lone "Rocky Part 2" inside Rocky's folder is the sequel, not a disc.
    if (partOf(only).word === 'part' && carriesName(only)) return null
    // One disc on its own says little: the last of a shelf's looks the same.
    if (!known && !carriesName(only) && !isNamedForFilm(name, files)) return null
  }
  // Its discs must not be offered one by one while that is not known.
  if (unreadable) return { kind: 'skip', reason: UNREADABLE }
  return { kind: 'item', discs: discs.length, ripped }
}

module.exports = { discCandidates, filmInDiscs, isDiscFolder }
