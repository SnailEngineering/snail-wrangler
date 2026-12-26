const { parseMovieFolder } = require('./folder-name')
const { sameTitle } = require('../../match')
const { isUnlike, keepingIds, folderIdOf } = require('./ids')

const isCalled = (title, metadata) => [metadata?.title, metadata?.originalTitle].some(name => name && sameTitle(name, title))

// What is wrong with a movie folder's current name and place. These drive the
// filters, the badges and — through `structural` on the diff — whether a
// proposal is offered as a fix at all.

function computeIssues(item, metadata, diff = null) {
  const issues = []
  const parsed = parseMovieFolder(item.folderName)
  // "Extended Stay" is a film, and no cut of "Stay".
  const isWhole = !!parsed.whole && isCalled(parsed.whole, metadata)
  const has = code => issues.some(i => i.code === code)

  switch (item.classification) {
    case 'missing_year':
      issues.push({ code: 'missing_year', label: 'No year in the folder name', severity: 'warning' })
      break
    case 'edition_in_title':
      // Behind a dash is where some layouts have it, and then nothing is wrong.
      if (!isWhole && !(diff?.proposed.folderName && diff.current.folderName === diff.proposed.folderName)) issues.push({ code: 'edition_in_title', label: 'Edition written into the title', severity: 'info' })
      break
    case 'no_folder':
      issues.push({ code: 'no_folder', label: 'Not in a folder of its own', severity: 'warning' })
      break
    case 'duplicate':
      issues.push({ code: 'duplicate', label: 'Duplicate entry', severity: 'error' })
      break
    case 'anomaly':
      issues.push({ code: 'anomaly', label: "Can't read this folder name", severity: 'warning' })
      break
  }

  // Where it sits is independent of what it is called: a scene-named film on a
  // genre shelf has both problems and neither label should hide the other.
  if (item.shelved) {
    issues.push({ code: 'shelved', label: 'Not at the library root', severity: 'info' })
  }

  if (metadata) {
    const kept = keepingIds(item, metadata)
    if (folderIdOf(kept)) {
      const { folderTmdbId: own } = kept
      issues.push({
        code: 'different_film',
        label: `The ID in the name is another film's — ${own ? `TMDB ${own}` : kept.folderImdbId}, and this was matched to ${own ? metadata.tmdbId : metadata.imdbId}`,
        severity: 'warning',
      })
    } else if (isUnlike(item, metadata)) {
      issues.push({
        code: 'different_film',
        label: `The ID in the name is of "${metadata.title}${metadata.year ? ` (${metadata.year})` : ''}", which is not what the folder is called`,
        severity: 'warning',
      })
    }

    // A year that disagrees is worse than one that is missing: a media server
    // will confidently match the wrong film.
    if (parsed.year && metadata.year && parsed.year !== metadata.year) {
      issues.push({
        code: 'wrong_year',
        label: `Year disagrees — TMDB says ${metadata.year}`,
        severity: 'warning',
      })
    }
    if (parsed.title && metadata.title && !isWhole && !sameTitle(parsed.title, metadata.title)) {
      issues.push({ code: 'wrong_title', label: 'Title differs from TMDB', severity: 'info' })
    }
  }

  if (item.filesUnclear) {
    issues.push({ code: 'files_unclear', label: 'Several film files — their names are left alone', severity: 'info' })
  }
  if (diff?.files) {
    issues.push({ code: 'file_names', label: 'File not named like its folder', severity: 'info' })
  }

  // Only visible once the proposed name is known. The id is reported as
  // missing only when the library's layout actually asks for one — under the
  // plain preset there is nothing missing.
  if (diff) {
    if (diff.year && !has('missing_year') && !has('wrong_year') && diff.proposed.year) {
      issues.push({
        code: diff.current.year ? 'wrong_year' : 'missing_year',
        label: diff.current.year ? 'Wrong year' : 'No year in the folder name',
        severity: 'warning',
      })
    }
    if (diff.id && !diff.current.imdbId && !diff.current.tmdbId) {
      issues.push({ code: 'missing_id', label: 'Missing provider ID', severity: 'info' })
    }
    // The folder is called something else and no parsed part says why, which
    // for a film means the name is resolution, source and release group. It
    // parses to the right title and year, so nothing above catches it — and it
    // is the single most obvious thing wrong with a downloaded library.
    //
    // Unless something above did catch it: an edition in the title and an
    // unreadable name are both renames with a reason already given, and saying
    // it twice tells the user nothing new.
    if (diff.name && !has('edition_in_title') && !has('anomaly') && !has('no_folder')) {
      // The one name that is right and still has to change: see sanitizeSegment.
      // With anything else wrong with it too, it is the junk that is named.
      const onlyDots = item.folderName.startsWith('.') && diff.proposed.folderName === item.folderName.replace(/^[. ]+/, '')
      // The cut is there, and the layout writes it another way.
      const { edition } = diff.current
      if (edition && edition === diff.proposed.edition && /\{\s*edition-/i.test(item.folderName) && !/\{\s*edition-/i.test(diff.proposed.folderName)) {
        issues.push({ code: 'edition_in_title', label: 'Edition is written another way than in the layout', severity: 'info' })
        return issues
      }
      const label = onlyDots ? 'Name starts with dots, which hides it from media servers' : 'Release junk in the folder name'
      issues.push({ code: 'release_noise', label, severity: 'warning' })
    }
  }

  return issues
}

module.exports = { computeIssues, isCalled }
