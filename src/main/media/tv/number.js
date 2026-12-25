const path = require('path')
const { VIDEO_EXTENSION_RE, unseparate } = require('../release-noise')
const { parseEpisodeName, SEASON_WORD } = require('./episode')
const { parseShowFolder, isMeant } = require('./show-name')

// What a number standing alone in a file's name says: `03.mkv`, `Show - 03 - Title`.
//
// It is counted from the start of its season or from the start of the show, and
// nothing in the name says which. The folder says, and so do the files beside it.

// A field that is a number and nothing else, at the start of what follows the first.
const NEXT_NUMBER_RE = /^e?(\d{1,4})(?=\s*(?:[-–[(]|$))/i

// `01-02.mkv` is two episodes and `02 - 01.mkv` a season and an episode, or either
// is an episode called by a number. A year is taken for a title.
function followedByNumber(number, title) {
  const next = NEXT_NUMBER_RE.exec(title ?? '')
  return !!next && (Number(next[1]) < 100 || Number(next[1]) === number + 1)
}

const withoutYear = show => String(show ?? '').replace(/\s*\(\d{4}\)$/, '')

// The file's name with the show's taken off the front, where that begins with a
// number and so would be read as one: `24 - 05.mkv`, `9-1-1 - 05.mkv`. Null for any
// other.
function afterShowName(fileName, show) {
  const name = unseparate(withoutYear(show)).toLowerCase()
  const file = unseparate(fileName.replace(VIDEO_EXTENSION_RE, ''))
  if (!/^\d/.test(name) || !file.toLowerCase().startsWith(name) || /^[a-z0-9]/i.test(file.slice(name.length))) return null
  return file.slice(name.length).replace(/^[\s\-–_.]+/, '')
}

// The number in one file's name, or null where there is none to believe. `beside`
// is whether another file in its folder has the number given.
function numberIn(fileName, show, beside = () => false) {
  const { absolute, title } = parseEpisodeName(fileName)
  if (absolute == null) return null
  const rest = afterShowName(fileName, show)
  if (rest != null) {
    const own = parseEpisodeName(rest)
    if (own.absolute != null) return followedByNumber(own.absolute, own.title) ? null : own.absolute
    // The show's name, unless it is the twenty-fourth of "24".
    if (!/^\d+$/.test(withoutYear(show)) || !beside(absolute - 1)) return null
  }
  return followedByNumber(absolute, title) ? null : absolute
}

// Every item with the number its name has, and for one in a folder of its show's,
// what the files there are numbered, as runs: [[1, 24]].
function withNumbers(items) {
  const read = items.map(item => parseEpisodeName(item.folderName).absolute)
  const folders = new Map()
  const folderOf = item => (item.segments ?? []).slice(0, -1).join(path.sep)
  items.forEach((item, i) => {
    if (read[i] == null) return
    const key = folderOf(item)
    if (!folders.has(key)) folders.set(key, { read: new Set(), numbers: new Set() })
    folders.get(key).read.add(read[i])
  })
  const numbers = items.map((item, i) => {
    if (read[i] == null) return null
    const folder = folders.get(folderOf(item))
    const number = numberIn(item.folderName, item.segments?.[0], n => folder.read.has(n))
    if (number != null) folder.numbers.add(number)
    return number
  })
  for (const folder of folders.values()) folder.runs = runsOf(folder.numbers)
  return items.map((item, i) => {
    const out = { ...item, absolute: numbers[i] }
    if (numbers[i] != null && item.segments?.length >= 3) out.folderNumbers = folders.get(folderOf(item)).runs
    return out
  })
}

function runsOf(numbers) {
  const runs = []
  for (const n of [...numbers].sort((a, b) => a - b)) {
    const last = runs.at(-1)
    if (last && n === last[1] + 1) last[1] = n
    else runs.push([n, n])
  }
  return runs
}

// Counted through the season list the provider gave, skipping season zero, which is
// specials and is not part of the running order. A season of unknown length stops
// the count: what comes after it could be anything.
function fromAbsolute(show, absolute) {
  let remaining = absolute
  for (const s of show?.seasons ?? []) {
    if (s.season === 0) continue
    if (!(s.episodeCount > 0)) return null
    if (remaining <= s.episodeCount) return { season: s.season, episode: remaining }
    remaining -= s.episodeCount
  }
  return null
}

// How many episodes the show had before a season, or null where that is not known.
function episodesBefore(show, season) {
  if (season === 1) return 0
  const seasons = (show?.seasons ?? []).filter(s => s.season > 0)
  const earlier = seasons.filter(s => s.season < season)
  if (!seasons.some(s => s.season === season) || earlier.some(s => !(s.episodeCount > 0))) return null
  return earlier.reduce((sum, s) => sum + s.episodeCount, 0)
}

// A folder that is a season's, or several, in words `seasonFromFolder` does not
// read: "Season 2 (2019)", "Season Two", "Show S02 1080p".
const SEASON_WORDS_RE = new RegExp(`(?<!\\p{L})(?:(?:${SEASON_WORD}|seasons|series)(?!\\p{L})|s\\d{1,4}(?![\\p{L}\\d]))`, 'iu')

// Whether the numbers in a folder are what a season's would be: they start where it
// starts, its own way of counting, or are the whole of it counted through the show.
// `Show/2` holding 5 to 8 is the second disc of the first season as like as not.
function startsOrFills(item, show, listed) {
  const own = [...listed].filter(k => k > 0)
  if (own.length === 0 || !item.folderNumbers) return false
  const [first, last] = [Math.min(...own), Math.max(...own)]
  const [from, to] = [item.folderNumbers[0][0], item.folderNumbers.at(-1)[1]]
  if (from <= first) return to <= last
  const before = episodesBefore(show, item.season)
  return before != null && item.folderNumbers.length === 1 && from === before + first && to === before + last
}

// The episode a bare number is, given the episodes of the season its folder names.
// `unsure` marks one that is shown and never safe. Null where it could as well be
// another one.
function placeNumber(item, show, episodes) {
  const n = item.absolute
  if (item.season == null) {
    const between = (item.segments ?? []).slice(1, -1)
    if (between.some(folder => SEASON_WORDS_RE.test(unseparate(folder.normalize('NFC'))))) return null
    const placed = fromAbsolute(show, n)
    return placed && between.length > 0 ? { ...placed, unsure: true } : placed
  }

  const listed = new Set((episodes ?? []).map(e => e.episode))
  const { season } = item
  if (item.bareSeason && !startsOrFills(item, show, listed)) return placeNumber({ ...item, season: null }, show, null)
  // Specials are numbered differently by everyone who numbers them.
  if (season === 0) return listed.has(n) ? { season, episode: n, unsure: true } : null

  const before = episodesBefore(show, season)
  const ofSeason = k => listed.has(k)
  // Unknown how many came before, only a first episode cannot be a later one's.
  const ofShow = k => (before == null ? k > 1 : listed.has(k - before))
  if (before === 0) return ofSeason(n) ? { season, episode: n } : null

  // What else is in the folder can only have been numbered one way, or the other.
  const runs = item.folderNumbers ?? [[n, n]]
  const some = (run, test) => { for (let k = run[0]; k <= run[1]; k++) if (test(k)) return true; return false }
  const bySeasonOnly = k => ofSeason(k) && !ofShow(k)
  const bySeason = runs.filter(run => some(run, bySeasonOnly))
  const byShow = runs.some(run => some(run, k => ofShow(k) && !ofSeason(k)))

  // The season's first, a prologue numbered nought aside.
  const first = Math.min(...[...listed].filter(k => k > 0))

  if (ofSeason(n) && (!ofShow(n) || (bySeason.length > 0 && !byShow))) {
    // A run that could go on from the season before is this one's only if it starts it:
    // 12 to 20 is as likely the last of one season and the first of the next.
    const inRun = bySeason.some(run => run[0] <= n && n <= run[1] && (run[0] <= first || !some(run, ofShow)))
    return { season, episode: n, ...(byShow || !inRun ? { unsure: true } : {}) }
  }
  if (before != null && ofShow(n) && byShow && bySeason.length === 0) {
    // The whole season and nothing else is no coincidence.
    const [[from, to]] = runs
    const whole = runs.length === 1 && from === before + first && to === before + Math.max(...listed) && to - from + 1 === [...listed].filter(k => k > 0).length
    return { season, episode: n - before, ...(whole ? {} : { unsure: true }) }
  }
  return null
}

// Whether a match is of the episodes that the name states, where it states any. One from
// a version that read "S01E01 - 24 Hours" as two is not.
function isAsNamed(item, metadata) {
  if (!(item.episodes?.length > 0)) return true
  const matched = metadata.episodes ?? [metadata.episode]
  return item.season === metadata.season && item.episodes.length === matched.length && item.episodes.every((n, i) => n === matched[i])
}

// Whether an earlier scan's match is one that would be made now. The show and its seasons
// are in the cache, so one that was in doubt costs nothing to ask about again.
function stillHolds(item, metadata) {
  // Found by a version that did not look at what the folder says of the show.
  const said = parseShowFolder(item.show)
  if (said.states && !metadata.showChosen && isMeant(said, metadata) !== true) return false
  // With no title, the season may have been out of reach, or not have been there yet.
  if (!metadata.title) return false
  if (item.episodes?.length > 1 && !metadata.allChecked) return false
  if (!isAsNamed(item, metadata)) return false
  if (item.episodes?.length > 0 || item.date) return true
  return item.absolute != null && !!metadata.numberChecked && !metadata.unsure
}

module.exports = { withNumbers, numberIn, fromAbsolute, episodesBefore, placeNumber, isAsNamed, stillHolds }
