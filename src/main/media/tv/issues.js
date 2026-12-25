const { sameTitle } = require('../../match')
const { parseEpisodeName } = require('./episode')
const { partIn } = require('./parts')
const { parseShowFolder, isMeant } = require('./show-name')

// Whether the year, the country or the id in the show's folder is another's. Of a match
// from before that was looked at, the year and the id can still be told.
const doubted = (item, metadata) => !!metadata.showDoubted || (!metadata.showChosen && isMeant(parseShowFolder(item.show), metadata) === false)

// What the show's folder is to be called, with a year in it where the layout has one. A
// layout whose first folder is something else says nothing of that.
function showFolder({ showName }, diff) {
  const proposed = diff?.proposed?.roleValues.show
  return proposed && showName && sameTitle(parseShowFolder(proposed).title, parseShowFolder(showName).title) ? proposed : showName
}

// What is wrong with an episode file's name and place.

function computeIssues(item, metadata, diff = null) {
  const issues = []
  const has = code => issues.some(i => i.code === code)

  switch (item.classification) {
    case 'unnumbered':
      issues.push({ code: 'unnumbered', label: "Can't tell which episode this is", severity: 'warning' })
      break
    case 'multi_episode':
      issues.push({
        code: 'multi_episode',
        label: `${item.episodes.length} episodes in one file`,
        severity: 'info',
      })
      break
    case 'special':
      issues.push({ code: 'special', label: 'Special', severity: 'info' })
      break
    case 'season_folder':
      issues.push({ code: 'season_folder', label: `Season folder is "${item.seasonFolder}"`, severity: 'warning' })
      break
    case 'no_season_folder':
      issues.push({ code: 'no_season_folder', label: 'Not in a season folder', severity: 'warning' })
      break
  }

  if (partIn(item, metadata) != null) {
    issues.push({ code: 'episode_in_parts', label: `Part ${item.part} of an episode in several files`, severity: 'info' })
  }

  if (metadata) {
    // The show folder disagreeing with the provider is the one that moves every
    // episode of the series, so it is worth saying plainly.
    const folder = showFolder(metadata, diff)
    if (item.show && folder && !sameTitle(item.show, folder)) {
      issues.push({
        code: 'wrong_show',
        label: `Show folder should be "${folder}"`,
        severity: 'warning',
      })
    }
    // Whoever edited it has said which show it is. One that stays where it is, is
    // no worse for it.
    if (!item.edited && diff?.changed && doubted(item, metadata)) {
      issues.push({ code: 'show_in_doubt', label: `"${item.show}" says it is another show than the one that was found`, severity: 'warning' })
    }
    if (metadata.unsure) {
      issues.push({ code: 'episode_in_doubt', label: 'The number could be another episode', severity: 'warning' })
    }
    if (!metadata.title) {
      issues.push({ code: 'no_episode_title', label: 'The provider has no title for this episode', severity: 'info' })
    }
  }

  if (diff) {
    // Only a name that states a number can state the wrong one. `01.mkv` states none:
    // it is not named for its episode, which is said once, below.
    const { season, episodes } = parseEpisodeName(item.folderName)
    const unstated = (season == null && diff.seasonNumber) || (episodes.length === 0 && diff.episodeNumber)
    if (season != null && diff.seasonNumber && !has('season_folder') && !has('no_season_folder')) {
      issues.push({ code: 'wrong_season', label: 'Wrong season number', severity: 'warning' })
    }
    if (episodes.length > 0 && diff.episodeNumber && !has('multi_episode')) {
      issues.push({ code: 'wrong_episode', label: 'Wrong episode number', severity: 'warning' })
    }
    // The file is named something else and no parsed part says why — a scene
    // release, or a bare "S01E03.mkv" with no title on it at all.
    if ((diff.name || unstated) && !has('unnumbered')) {
      issues.push({ code: 'file_name', label: 'File is not named for its episode', severity: 'warning' })
    }
  }

  return issues
}

module.exports = { computeIssues }
