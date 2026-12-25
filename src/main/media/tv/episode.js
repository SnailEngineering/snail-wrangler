const { VIDEO_EXTENSION_RE, unseparate, stripNoise, tidy } = require('../release-noise')

// How an episode file's name is read.
//
// Every convention anyone has used is in a library somewhere: `S01E01`, the
// older `1x01`, two episodes in one file, specials in season zero, anime
// numbered straight through with no seasons at all, and daily shows numbered
// by date. What they have in common is that *something* in the name says which
// episode this is; the rest is the show, the title, and release noise.
//
// Nothing here reads the path. A file named `S01E03.mkv` says nothing about
// its show — that comes from the folders above it, which is the type's job to
// supply, not this file's.

// `S01E02`, `s1e2`. What more the file holds is read from what follows: see `alsoIn`.
const SEASON_EPISODE_RE = /\bs(\d{1,4})[\s._-]*e(\d{1,4})/i
// The older form, `1x01`.
const CROSS_RE = /\b(\d{1,4})\s*x\s*(\d{1,4})(?=\b|x\d)/gi

// Between two episodes of one file: `S01E01-E02`, `S01E01 S01E02`, `S01E07+08`.
const BETWEEN = String.raw`[\s._\-–—+&,]*(?:and\s+)?`
// Each with its season, `S01E01-S01E02` and `1x03-1x04`; without, `S01E01E02` and
// `1x01x02`; and as a number alone, `S01E01-02`, which is no resolution either.
const NEXT_STATED = {
  se: new RegExp(String.raw`${BETWEEN}s(\d{1,4})[\s._-]*e(\d{1,4})(?!\d)`, 'iy'),
  x: new RegExp(String.raw`${BETWEEN}\b(\d{1,4})\s*x\s*(\d{1,4})(?!\d)`, 'iy'),
}
const NEXT_MARKED = { se: new RegExp(String.raw`${BETWEEN}e\s*(\d{1,4})(?!\d)`, 'iy'), x: /\s*x\s*(?!26[3-6](?!\d))(\d{1,4})(?!\d)/iy }
const NEXT_NUMBER = /(\s*)([-–—+&,])(\s*)(\d{1,4})(?!\d|[pik]\b|\s?x\s?\d|[\s-]?bit\b)/iy

// `1920x1080`, in brackets or not. A season may be a year, `2019x03`, and a year has
// no more episodes than days.
const RESOLUTION_RE = /[([{]?\s*\b(\d{3,4})\s?x\s?(\d{3,4})[pi]?\b\s*[)\]}]?|[([{]\s*(?:16x9|4x3)\s*[)\]}]/gi
const isSeason = n => n < 100 || (n >= 1900 && n < 2100)
const isCross = (season, episode) => isSeason(season) && (season < 100 || episode <= 366)
const withoutResolution = s => s.replace(RESOLUTION_RE, (all, across, down) => (across && isCross(Number(across), Number(down)) ? all : ' '))

// A daily show: `2021-05-03`, `2021.05.03`.
const DATE_RE = /\b(\d{4})[.\-_ ](\d{2})[.\-_ ](\d{2})\b/
// Anime numbered straight through, written as its own field between
// separators: `Show - 001 - Title`, `Show - 12 [Group]`. Deliberately narrow:
// a bare number anywhere in a name is far more often part of the title.
const ABSOLUTE_RE = /(?:^|\s[-–]\s)(\d{1,4})(?=\s*(?:[-–[(]|$))/

const num = s => parseInt(s, 10)

// Whether a number set apart by spaces is another episode, or how the title begins:
// "S01E05 - 24 Hours". The one that comes next is, and so is a later one with nothing
// said after it. After a comma it is a title: "S01E08, 9 Lives".
function isAnother(n, last, by, rest) {
  if (n === last + 1 && by !== ',') return true
  return n > last && n < 1000 && /^\s*(?:$|[-–—[(])/.test(stripNoise(rest))
}

// The other episodes named after the first one, which ends at `end`. `apart` where one
// of them is of another season, which nothing here has a name for.
function alsoIn(name, end, form, season, first) {
  const episodes = [first]
  const read = (re, at) => { re.lastIndex = at; return re.exec(name) }
  for (;;) {
    const ahead = read(NEXT_STATED[form], end)
    // One from before is what the title refers to: "S01E15 - S01E01 Again".
    const stated = ahead && [num(ahead[1]) - season, num(ahead[2]) - episodes.at(-1)].find(n => n !== 0) < 0 ? null : ahead
    if (stated && num(stated[1]) !== season) return { episodes, end, apart: true }
    const follows = stated ? null : read(NEXT_MARKED[form], end)
    // Nor is "S01E27 - E5" two, though "S01E02E01" is.
    const found = stated ?? (follows && /\s/.test(follows[0]) && num(follows[1]) < episodes.at(-1) ? null : follows)
    const alone = found ? null : read(NEXT_NUMBER, end)
    if (!found && !alone) break
    const next = num((found ?? alone).at(-1))
    const until = end + (found ?? alone)[0].length
    if (alone && (alone[1] || alone[3]) && !isAnother(next, episodes.at(-1), alone[2], name.slice(until))) break
    if (!episodes.includes(next)) episodes.push(next)
    end = until
  }
  return { episodes, end, apart: false }
}

function marked(name, form, found) {
  const season = num(found[1])
  const { episodes, end, apart } = alsoIn(name, found.index + found[0].length, form, season, num(found[2]))
  const at = { at: found.index, length: end - found.index }
  return apart ? { season: null, episodes: [], ...at } : { season, episodes, ...at }
}

// Where the episode marker sits, so the show can be read from before it and
// the title from after it.
function findMarker(name) {
  const se = name.match(SEASON_EPISODE_RE)
  if (se) return marked(name, 'se', se)

  const cross = [...name.matchAll(CROSS_RE)].find(m => isCross(num(m[1]), num(m[2])))
  if (cross) return marked(name, 'x', cross)

  const date = name.match(DATE_RE)
  if (date) {
    return {
      season: null,
      episodes: [],
      date: `${date[1]}-${date[2]}-${date[3]}`,
      at: date.index,
      length: date[0].length,
    }
  }

  const absolute = name.match(ABSOLUTE_RE)
  if (absolute) {
    const at = absolute.index + absolute[0].length - absolute[1].length
    return { season: null, episodes: [], absolute: num(absolute[1]), at, length: absolute[1].length }
  }

  return null
}

// One file of an episode that is in several, `S01E02 - cd1`. Written apart, "disc 1" may
// as well be how the title ends: see parts.js, which looks at the files beside it.
const PART_RE = /(?:^|(?<=[^\p{L}\p{N}]))[([]?(?:cd|dis[ck])(\d{1,2})[)\]]?$/iu

// Split an episode file's name into what it says about itself.
//
// `season` is null when the name does not carry one — an anime numbered
// straight through, a daily show, or a file called plainly `03.mkv`. The
// season then has to come from the folder, which is not this function's to
// know.
function parseEpisodeName(name) {
  const raw = String(name ?? '').trim().replace(VIDEO_EXTENSION_RE, '')
  const cleaned = unseparate(withoutResolution(unseparate(raw)))

  const marker = findMarker(cleaned)
  if (!marker) {
    return {
      show: tidy(stripNoise(cleaned)),
      season: null, episodes: [], absolute: null, date: null, title: '',
    }
  }

  const show = tidy(stripNoise(cleaned.slice(0, marker.at)))

  // What follows the marker is the episode title — and, on a scene release,
  // the file's own description with a release group stapled to the end. The
  // group is only cut when there was noise to cut it from: "Spider-Man" and
  // "x264-GROUP" have the same shape, and only one of them is a group.
  const tail = cleaned.slice(marker.at + marker.length)
  const noisy = stripNoise(tail) !== tail
  const said = tidy(stripNoise(noisy ? tail.replace(/(?<=\S)-[A-Za-z0-9]{2,15}\s*$/, '') : tail))

  const part = PART_RE.exec(said)
  const title = part ? tidy(said.slice(0, part.index)) : said

  return {
    show,
    season: marker.season ?? null,
    episodes: marker.episodes ?? [],
    absolute: marker.absolute ?? null,
    date: marker.date ?? null,
    title,
    ...(part ? { part: num(part[1]) } : {}),
  }
}

// The word for a season, in the languages libraries are kept in. One that also means
// a whole show, as "série" does, is not among them.
const FOREIGN_SEASON = 'staffel|saison|temporada|stagione|seizoen|säsong|sasong|sæson|saeson|sesong|sezon|sezona|kausi|évad|сезон'
const SEASON_WORD = `season|${FOREIGN_SEASON}`

// A season folder, in every spelling: `Season 01`, `Season1`, `S01`, `s 1`, `2. Staffel`,
// and the two names a media server gives season zero.
const SEASON_FOLDER_RE = new RegExp(`^(?:${SEASON_WORD}|series|s)[\\s._-]*(\\d{1,4})$`, 'iu')
const NUMBERED_SEASON_RE = new RegExp(`^(\\d{1,2})[.ªº]?\\s*(?:${FOREIGN_SEASON})$`, 'iu')
const SPECIALS_FOLDER_RE = /^(?:specials?|season\s*0+|extras?)$/i

// The season a folder name states, or null when it states none. Season zero is
// specials and is a real answer, so this returns a number rather than a truthy
// value.
function seasonFromFolder(name) {
  const trimmed = String(name ?? '').normalize('NFC').trim()
  if (SPECIALS_FOLDER_RE.test(trimmed)) return 0
  const m = trimmed.match(SEASON_FOLDER_RE) ?? trimmed.match(NUMBERED_SEASON_RE)
  return m ? num(m[1]) : null
}

// Season zero is where a show's specials live, by every convention there is.
const isSpecial = season => season === 0
// More than one episode in a single file. It cannot be renamed to one episode's
// name without losing the other, which is why these are never bulk-approved.
const isMultiEpisode = episodes => (episodes?.length ?? 0) > 1

module.exports = {
  parseEpisodeName, seasonFromFolder, isSpecial, isMultiEpisode,
  SEASON_FOLDER_RE, SPECIALS_FOLDER_RE, SEASON_WORD,
}

// --- how two episode names compare ---------------------------------------

const sameText = (a, b) => (a ?? '') === (b ?? '')
const sameEpisodes = (a, b) =>
  (a ?? []).length === (b ?? []).length && (a ?? []).every((n, i) => n === b[i])

// These keys are deliberately not `show`, `season` or `episode`: those are the
// *path roles* — the folders — and the diff keeps both sets in one object. A
// name part sharing a role's name would silently overwrite it, and the folder
// comparison would be lost.
function compare(a, b) {
  return {
    seasonNumber: a.season !== b.season,
    episodeNumber: !sameEpisodes(a.episodes, b.episodes),
    showInName: !sameText(a.show, b.show),
    episodeTitle: !sameText(a.title, b.title),
  }
}

// The name parser as the shared diff consumes it.
const names = {
  parse: parseEpisodeName,
  compare,
  // Getting the season or the episode wrong files this under another episode
  // entirely. The title is structural too, which it is not for a book: a
  // media server reads an episode by its numbering, but a person reads the
  // library by its names, and "S01E03.mkv" tells them nothing.
  structural: ['seasonNumber', 'episodeNumber', 'episodeTitle', 'name'],
  order: ['seasonNumber', 'episodeNumber', 'showInName', 'episodeTitle'],
  labels: {
    seasonNumber: 'season number',
    episodeNumber: 'episode number',
    showInName: 'show name in the file',
    episodeTitle: 'episode title',
    // The core's own two, said the way a television library would say them.
    location: 'the show or season folder',
    name: 'how the file is named',
  },
}

module.exports.compare = compare
module.exports.names = names
