const path = require('path')
const { parseMovieFolder } = require('./folder-name')
const { partsAmong, companionsOfParts } = require('./parts')
const { videoFiles } = require('../video')
const { sameTitle, similarity, sharesPrefix } = require('../../match')
const { sidecarsFor, fileMoves, partSuffixFor } = require('../../../shared/sidecars.mjs')

// Whether a file says that it is another film than its folder does, by the title and by the
// year. By one of them alone it may be this one, called carelessly.
function isAnotherFilm(name, folder) {
  const { title, year } = parseMovieFolder(name)
  if (!title || !folder.title || !year || !folder.year || year === folder.year) return false
  return !sameTitle(title, folder.title) && !sharesPrefix(title, folder.title) && similarity(title, folder.title) < 0.6
}

// The film files in a film's own folder, for a library that has them renamed with it.
// Nearly always one. Several are the cuts of one film, each saying which it is.
//
//   [{ name, edition, beside }]   `beside` is what is named after it, and goes along
//
// Null where it is not plain which file is what. Those names are left alone: a file
// called the wrong film, or the wrong cut, is worse than one called nothing much.
function versionsIn(folderName, entries) {
  const names = videoFiles(entries).map(e => e.name)
  if (names.length === 0) return null
  const folder = parseMovieFolder(folderName)
  const parts = partsAmong(names)
  if (parts.size > 0) {
    const [first] = parts.values()
    // The whole folder is one film in parts, or it is not known what it is.
    if (!first.names || first.names.length !== names.length) return null
    const [name] = first.names
    if (isAnotherFilm(name, folder)) return null
    return [{ name, edition: parseMovieFolder(name).edition ?? null, beside: companionsOfParts(first.names, entries, names) }]
  }
  const version = name => ({ name, edition: parseMovieFolder(name).edition ?? null, beside: sidecarsFor(name, entries, names) })
  if (names.length === 1) return isAnotherFilm(names[0], folder) ? null : [version(names[0])]

  const cuts = names.sort().map(version)
  const ofThisFilm = cuts.every(({ name }) => {
    const { title, year } = parseMovieFolder(name)
    return sameTitle(title, folder.title) && (!year || !folder.year || year === folder.year)
  })
  const said = new Set(cuts.map(cut => (cut.edition ?? '').toLowerCase()))
  return ofThisFilm && said.size === cuts.length ? cuts : null
}

// What a scan keeps of it. A cut that only the file says is the folder's as well, or
// renaming the file would lose it.
function filmFields(folderName, entries, edition, { together = false } = {}) {
  const versions = versionsIn(folderName, entries)
  if (!versions) return { filesUnclear: true }
  return {
    films: { versions, together: !!together },
    edition: versions.length > 1 ? null : edition ?? versions[0].edition,
  }
}

// The renames in a folder, by name: `stemFor` answers what a cut's file is to be called.
function renamesIn({ versions }, stemFor) {
  return versions.flatMap(({ name, edition, beside }) => {
    const to = `${stemFor(edition)}${partSuffixFor(name, beside)}${path.extname(name)}`
    return fileMoves({ from: name, to, sidecars: beside })
  }).filter(({ from, to }) => from !== to)
}

module.exports = { versionsIn, filmFields, renamesIn }
