const path = require('path')
const { parseMovieFolder } = require('./folder-name')
const { sidecarsFor } = require('../../../shared/sidecars.mjs')
const { isShelfOfFilms, isNamedForFilm } = require('./shelf')
const { filmInside, readCandidates, filmInDiscs, isDiscFolder } = require('./discs')
const { filmFields } = require('./versions')
const { partsAmong, companionsOfParts, unaccountedParts } = require('./parts')
const { EXTRAS_RE, DISC_RIP_RE, videoFiles, contentDirs, VIDEO_EXTENSIONS } = require('../video')

// What makes a folder a movie. The shared scanner walks the tree, guards the
// depth and reports what it skipped; this answers the one question that
// differs per media type. What counts as a video file, an extras folder or a
// sample is shared with television, which meets all the same things.

// True when a folder holds the film itself — the same question preflight asks
// of a destination's ancestors, to be sure a movie is not about to be moved
// inside another movie.
//
// A film can also be all in folders: a ripped disc, or one folder per disc.
// `folderName` is the folder's own, which "Heat CD1" needs to be read against.
function looksLikeItemFolder(entries, folderName = '') {
  const film = parseMovieFolder(folderName)
  return videoFiles(entries).length > 0 ||
    entries.some(e => e.isDirectory() && (/^(?:video_ts|bdmv)$/i.test(e.name) || isDiscFolder(e.name, film)))
}

// The fields this type reads off a folder name, so an item rebuilt from its
// stored row carries what a fresh scan would have given it.
function fieldsFromName(name) {
  const { title, year, imdbId, tmdbId, edition } = parseMovieFolder(name)
  return { nameTitle: title, year, imdbId, tmdbId, edition }
}

// One folder, one verdict.
//
// A folder of nothing but video files is one film — in parts, or beside its
// extras — unless the files are plainly different films (see `shelf.js`).
//
// The awkward case is a folder holding both video files and real subfolders. It
// may be a genre shelf with one loose film left in it, and calling that one
// movie would hide everything underneath it. So it is a film only when it is
// named for one and no folder in it, a soundtrack or scans, holds another;
// otherwise the walk continues and the loose files are reported as strays.
async function detectItem({ dir, entries, subdirs, readDir, options = {} }) {
  const name = path.basename(dir)
  if (EXTRAS_RE.test(name)) return { kind: 'skip', reason: 'extras folder' }

  const fields = fieldsFromName(name)
  const films = videoFiles(entries)
  const discRip = (subdirs ?? []).some(d => DISC_RIP_RE.test(d.name))
  const ownFilm = discRip || (films.length > 0 &&
    (fields.year || fields.imdbId || fields.tmdbId || isNamedForFilm(name, films.map(e => e.name))))
  const holdsNoOther = async () => (await filmInside(dir, subdirs, readDir)) === false

  if (contentDirs(subdirs).length === 0 || (ownFilm && await holdsNoOther())) {
    if (films.length > 0) {
      if (!discRip && isShelfOfFilms(name, films.map(e => e.name))) return { kind: 'recurse' }
      if (!options.renameFiles || discRip) return { kind: 'item', fields }
      return { kind: 'item', fields: { ...fields, ...filmFields(name, entries, fields.edition, { together: options.cutsTogether }) } }
    }
    // A ripped disc has no video file of its own — the stream is inside
    // VIDEO_TS or BDMV, and this folder is still the movie.
    if (discRip) return { kind: 'item', fields: { ...fields, discRip: true } }
    return { kind: 'skip', reason: 'no video files' }
  }

  const inDiscs = filmInDiscs(dir, entries, await readCandidates(dir, entries, readDir))
  if (inDiscs?.kind === 'skip') return inDiscs
  if (inDiscs) {
    return {
      kind: 'item',
      fields: { ...fields, multiDisc: true, discCount: inDiscs.discs, ...(inDiscs.ripped ? { discRip: true } : {}) },
    }
  }

  return { kind: 'recurse' }
}

// Preflight's last look at a folder: whether it is one disc of a film, which a
// scan stored before discs were kept together lists as a film of its own.
// `entriesOf` reads a directory, and answers null when it cannot.
function discOf({ from, entriesOf }) {
  const name = path.basename(from)
  const dir = path.dirname(from)
  const film = path.basename(dir)
  if (!isDiscFolder(name, parseMovieFolder(film))) return null
  const entries = entriesOf(dir)
  if (!entries) return 'the folder it is in could not be read'
  return filmInDiscs(dir, entries, child => entriesOf(path.join(dir, child)))
    ? `${name} is one disc of the film in ${film} — re-scan before moving this`
    : null
}

// Video files that are not inside a folder of their own.
//
// Fixing one means moving a *file* — the film and its subtitles into a folder
// named after them — which is the one thing this app does not do unless asked.
// So it is a per-library setting: off, a loose film is reported and left
// alone; on, it becomes an item with a proposal like any other.
//
// A film in parts is one item, the first part, and the rest travel with it.
function filesIn({ entries, options = {} }) {
  const films = videoFiles(entries)
  const names = films.map(e => e.name)
  if (!options.foldFlatFiles) {
    return names.map(name => ({ name, kind: 'skip', reason: 'loose video file — not in a folder of its own' }))
  }

  const parts = partsAmong(names)
  return names.flatMap(name => {
    const verdict = parts.get(name)
    if (verdict?.reason) return [{ name, kind: 'skip', reason: verdict.reason }]
    if (verdict && verdict.names[0] !== name) return []
    // The subtitles, .nfo and artwork beside it, which have to travel with it:
    // a media server matched them by name.
    const sidecars = verdict ? companionsOfParts(verdict.names, entries, names) : sidecarsFor(name, entries, names)
    const together = options.renameFiles && options.cutsTogether ? { together: true } : {}
    return [{ name, kind: 'item', fields: { ...fieldsFromName(name), sidecars, ...together } }]
  })
}

// Preflight's last look at a loose film: whether the disk holds a part of it
// that would be left behind.
function leftBehind({ name, sidecars, entries }) {
  return unaccountedParts(name, sidecars ?? [], videoFiles(entries).map(e => e.name))
}

// Whether a film that was loose is the one film in the folder it is in, and so what the
// folder is.
function isAllIn({ name, sidecars, entries }) {
  const films = videoFiles(entries).map(e => e.name)
  return films.includes(name) && films.every(film => film === name || sidecars.includes(film))
}

module.exports = {
  detectItem, looksLikeItemFolder, filesIn, leftBehind, isAllIn, discOf, fieldsFromName,
  VIDEO_EXTENSIONS, EXTRAS_RE, DISC_RIP_RE,
}
