const { parseMovieFolder } = require('./folder-name')
const { similarity, sharesPrefix, sameTitle } = require('../../match')

// The ids a film's folder has, held against those of the film it was matched to.
//
// A folder with an id of its own is that film, whatever a search for its title finds.
// Where the match is another, the folder keeps its id, noted on the record as
// `folderTmdbId` and `folderImdbId`, until somebody says which film it is. An item that
// was edited has the ids it was given.

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()

// Whether two sets of ids are of two films. An id only one of them has says nothing.
function areApart(item, metadata) {
  return ['tmdbId', 'imdbId'].some(id => item[id] && metadata[id] && !same(item[id], metadata[id])) ||
    // An id that TMDB has nothing for, so that the film was found by its name.
    !!(item.tmdbId && !metadata.tmdbId)
}

function keepingIds(item, metadata) {
  if (!metadata || item.edited || metadata.idsGiven || metadata.folderTmdbId || metadata.folderImdbId || !areApart(item, metadata)) return metadata
  return {
    ...metadata,
    ...(item.tmdbId ? { folderTmdbId: item.tmdbId } : {}),
    ...(item.imdbId ? { folderImdbId: item.imdbId } : {}),
  }
}

// Whether a film was found by an id in the name of a folder that is called nothing like
// it, and is not of its year either: a digit of the id is as likely to be wrong.
function isUnlike(item, metadata) {
  if (item.edited || metadata.idsGiven || !['tmdbId', 'imdbId'].some(id => item[id] && metadata[id] && same(item[id], metadata[id]))) return false
  const { title, whole, year } = parseMovieFolder(item.folderName ?? '')
  if (!title || (year && String(year) === String(metadata.year))) return false
  return ![title, whole].filter(Boolean).some(name => [metadata.title, metadata.originalTitle].filter(Boolean)
    .some(called => sameTitle(name, called) || similarity(name, called) >= 0.6 || sharesPrefix(name, called) ||
      (!year && `${name} `.toLowerCase().startsWith(`${called} `.toLowerCase()))))
}

const folderIdOf = metadata => metadata?.folderTmdbId ?? metadata?.folderImdbId ?? null

module.exports = { areApart, isUnlike, keepingIds, folderIdOf }
