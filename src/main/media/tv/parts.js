const { parseEpisodeName } = require('./episode')
const { partOf, stemOf, sameWords } = require('../../../shared/sidecars.mjs')

// An episode that is in several files: `S01E02 - cd1.avi` and `S01E02 - cd2.avi`. Each
// keeps its number when it is filed, or both would have one name and the second half
// would look like another copy of the first.
//
// "cd1" says so by itself. "Part 1" is how a title ends as often as not, and only says
// it where a part two is there that is called the same and is the same episode.
function withParts(items) {
  const alike = Map.groupBy(items, item => {
    const part = partOf(stemOf(item.folderName))
    return part && JSON.stringify([(item.segments ?? []).slice(0, -1), sameWords(part.before), sameWords(part.after)])
  })
  return items.map(item => {
    const part = partOf(stemOf(item.folderName))
    const own = parseEpisodeName(item.folderName).part ?? null
    if (!part) return own == null ? item : { ...item, part: own }
    const group = alike.get(JSON.stringify([(item.segments ?? []).slice(0, -1), sameWords(part.before), sameWords(part.after)]))
    const others = group.some(other => partOf(stemOf(other.folderName)).n !== part.n)
    const n = own ?? (others && numbered(item) ? part.n : null)
    return n == null ? item : { ...item, part: n }
  })
}

// Whether the number of the episode is not the part's own: with "Part 1" and "Part 2"
// all that parts two names, that is what each of them is called by.
const numbered = item => item.episodes?.length > 0 || item.absolute != null || !!item.date

// As films in parts are written, which both media servers read as one.
const partSuffix = part => (part == null ? '' : ` - cd${part}`)

// The part a file is, unless what reads as one is how its title ends: an episode may be
// called "CD1".
function partIn(item, metadata) {
  if (item.part == null) return null
  const title = sameWords(metadata?.title ?? '')
  return partOf(metadata?.title ?? '') && sameWords(stemOf(item.folderName)).endsWith(title) ? null : item.part
}

module.exports = { withParts, partSuffix, partIn }
