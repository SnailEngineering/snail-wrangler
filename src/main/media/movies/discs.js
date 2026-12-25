const path = require('path')
const { parseMovieFolder } = require('./folder-name')
const { isShelfOfFilms, isNamedForFilm, isCollection } = require('./shelf')
const { compact, key, sameTitle } = require('../../match')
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

const dirsOf = entries => (entries ?? []).filter(e => e.isDirectory())
const isRip = entries => dirsOf(entries).some(d => DISC_RIP_RE.test(d.name))
const holdsFilm = entries => videoFiles(entries).length > 0 || isRip(entries)

// How far below a disc's neighbours to look for a film. Deeper than the scan
// itself goes, in any library a person made.
const DEEPEST = 4

// "CD1", "Disc 2", "1 of 2", or the same after the film's own name: "Heat CD1".
// "Part 1" is in the titles of films, so it counts only under a folder with a year.
function isDiscFolder(name, film) {
  const part = partOf(name)
  if (!part || key(part.after)) return false
  if (part.word === 'part' && !film.year) return false
  const { title } = parseMovieFolder(part.before)
  // In other letters than the film's, it may be the same name all the same.
  if (!compact(part.before) && (!key(part.before) || compact(film.title))) return true
  return key(title) !== '' && sameTitle(title, film.title)
}

// "Heat CD1": the folder is named for the film above it, which is what ties a
// disc to it when nothing else does.
const carriesName = child => !!key(partOf(child).before)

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

// Reads what `filmInDiscs` will ask for, and answers its `listing`.
async function readCandidates(dir, entries, readDir) {
  const film = parseMovieFolder(path.basename(dir))
  const read = new Map()
  async function visit(rel, depth) {
    const inside = await readDir(path.join(dir, rel))
    read.set(rel, inside)
    // Only a disc's own folder is looked below once a film has been found.
    if (!inside || depth >= DEEPEST || (holdsFilm(inside) && !(depth === 0 && isDiscFolder(rel, film)))) return
    for (const d of contentDirs(dirsOf(inside))) await visit(path.join(rel, d.name), depth + 1)
  }
  for (const child of discCandidates(dir, entries)) await visit(child, 0)
  return rel => read.get(rel)
}

// Whether there is a film anywhere in a folder, or null when that cannot be
// told. Scans and covers in folders of their own are not one.
function filmBelow(rel, listing, depth) {
  const inside = depth > DEEPEST ? null : listing(rel)
  if (!inside) return null
  if (holdsFilm(inside)) return true
  const below = contentDirs(dirsOf(inside)).map(d => filmBelow(path.join(rel, d.name), listing, depth + 1))
  if (below.includes(true)) return true
  return below.includes(null) ? null : false
}

// The verdict on a folder holding disc folders, or null when it is not one film.
// `listing` answers the entries of a folder below `dir`, or nothing for one that
// cannot be read.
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
    const disc = isDiscFolder(child, film)
    if (holdsFilm(inside) && !disc) return null
    // Something deeper may be a film of its own.
    for (const d of contentDirs(dirsOf(inside))) {
      const deeper = filmBelow(path.join(child, d.name), listing, 1)
      if (deeper) return null
      if (deeper === null) {
        unreadable = true
        unreadableDisc ||= disc
      }
    }
    if (!holdsFilm(inside)) continue
    const films = videoFiles(inside)
    const rip = isRip(inside)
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

// `filmBelow` for a whole folder, reading as it goes and stopping at the first
// film: whether any of the folders in it holds one.
async function filmInside(dir, subdirs, readDir, depth = 1) {
  if (depth > DEEPEST) return null
  let unread = false
  for (const d of contentDirs(subdirs)) {
    const child = path.join(dir, d.name)
    const inside = await readDir(child)
    const film = !inside ? null : holdsFilm(inside) || await filmInside(child, dirsOf(inside), readDir, depth + 1)
    if (film) return true
    unread ||= film === null
  }
  return unread ? null : false
}

module.exports = { filmInside, readCandidates, filmInDiscs, isDiscFolder }
