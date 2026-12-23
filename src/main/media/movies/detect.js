const path = require('path')
const { parseMovieFolder } = require('./folder-name')
const { sidecarsFor } = require('../../../shared/sidecars.mjs')
const { isShelfOfFilms } = require('./shelf')
const { EXTRAS_RE, DISC_RIP_RE, videoFiles, contentDirs, VIDEO_EXTENSIONS } = require('../video')

// What makes a folder a movie. The shared scanner walks the tree, guards the
// depth and reports what it skipped; this answers the one question that
// differs per media type. What counts as a video file, an extras folder or a
// sample is shared with television, which meets all the same things.

// True when a folder holds the film itself — the same question preflight asks
// of a destination's ancestors, to be sure a movie is not about to be moved
// inside another movie.
function looksLikeItemFolder(entries) {
  return videoFiles(entries).length > 0
}

// The fields this type reads off a folder name, so an item rebuilt from its
// stored row carries what a fresh scan would have given it.
function fieldsFromName(name) {
  const { year, imdbId, tmdbId, edition } = parseMovieFolder(name)
  return { year, imdbId, tmdbId, edition }
}

// One folder, one verdict.
//
// A folder of nothing but video files is one film — in parts, or beside its
// extras — unless the files are plainly different films (see `shelf.js`).
//
// The awkward case is a folder holding both video files and real subfolders —
// a genre shelf with one loose film left in it. Calling that one movie would
// hide everything underneath it, so the walk continues and the loose files are
// reported as strays instead.
async function detectItem({ dir, entries, subdirs }) {
  const name = path.basename(dir)
  if (EXTRAS_RE.test(name)) return { kind: 'skip', reason: 'extras folder' }

  const fields = fieldsFromName(name)
  const shelves = contentDirs(subdirs)
  const films = videoFiles(entries)

  if (shelves.length === 0) {
    const discRip = (subdirs ?? []).some(d => DISC_RIP_RE.test(d.name))
    if (films.length > 0) {
      if (!discRip && isShelfOfFilms(name, films.map(e => e.name))) return { kind: 'recurse' }
      return { kind: 'item', fields }
    }
    // A ripped disc has no video file of its own — the stream is inside
    // VIDEO_TS or BDMV, and this folder is still the movie.
    if (discRip) return { kind: 'item', fields: { ...fields, discRip: true } }
    return { kind: 'skip', reason: 'no video files' }
  }

  return { kind: 'recurse' }
}

// Video files that are not inside a folder of their own.
//
// Fixing one means moving a *file* — the film and its subtitles into a folder
// named after them — which is the one thing this app does not do unless asked.
// So it is a per-library setting: off, a loose film is reported and left
// alone; on, it becomes an item with a proposal like any other.
function filesIn({ entries, options = {} }) {
  const films = videoFiles(entries)
  const names = films.map(e => e.name)
  return films.map(e => (
    options.foldFlatFiles
      ? {
          name: e.name,
          kind: 'item',
          // The subtitles, .nfo and artwork beside it, which have to travel
          // with it: a media server matched them by name.
          fields: { ...fieldsFromName(e.name), sidecars: sidecarsFor(e.name, entries, names) },
        }
      : {
          name: e.name,
          kind: 'skip',
          reason: 'loose video file — not in a folder of its own',
        }
  ))
}

module.exports = {
  detectItem, looksLikeItemFolder, filesIn, fieldsFromName,
  VIDEO_EXTENSIONS, EXTRAS_RE, DISC_RIP_RE,
}
