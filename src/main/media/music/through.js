const { parseTrackName } = require('./track')
const { titleAgrees, sameTitle, ownTitle } = require('./title')

// Files numbered straight through the discs of a release: 1 to 10 for two discs of five,
// where MusicBrainz has 1 to 5 twice.
//
// A number past the end of disc one may as well be on a pressing that this is not, so
// what proves it is asked of all the files at once: the last of them is the last of the
// release, each is on the disc it says it is on, if it says so, and none of their titles
// is another song's.

function discsOf(release) {
  let before = 0
  return (release.discs ?? []).map(({ disc, tracks }) => {
    const at = { disc, tracks, before }
    before += tracks.length
    return at
  })
}

const discOfNumber = (discs, n) => discs.find(d => n > d.before && n <= d.before + d.tracks.length)

function placeAt(discs, n) {
  const at = discOfNumber(discs, n)
  return { disc: at.disc, ...at.tracks[n - at.before - 1], ...(at.before > 0 ? { countedAs: n } : {}) }
}

// The number over all discs that a file named "2-01" has, where its tags do not say
// otherwise. That is what one of these is called once it has been filed.
function filedAs(item, discs) {
  const name = parseTrackName(item.folderName)
  const at = name.disc != null && discs.find(d => d.disc === name.disc)
  if (!at || !(name.track >= 1 && name.track <= at.tracks.length)) return null
  const n = at.before + name.track
  return item.tags?.track == null || item.tags.track === n ? n : null
}

const agrees = (item, release, placed) => titleAgrees(item, {
  ...placed, album: release.album, edition: release.edition, albumArtist: release.albumArtist, artist: placed.artist ?? release.albumArtist,
})
const objects = (item, release, placed) => agrees(item, release, placed) === false

// Whether the album's files are numbered so. `known` is whether some of them are filed
// from their tags alone: those keep the numbers they have, and the rest go with them.
//
// `confirmed` is whether a title of any of them says so too. Without one, a hidden first
// track and a last that is missing look just the same, with every file one song out.
function runsThrough({ files, known }, release) {
  const discs = discsOf(release)
  if (known || discs.length < 2) return null
  let confirmed = false
  const total = discs.reduce((n, d) => n + d.tracks.length, 0)
  const at = new Map()
  for (const { item } of files) {
    const n = filedAs(item, discs) ?? item.track
    if (n == null) continue
    const on = discOfNumber(discs, n)
    if (!on || (item.disc != null && item.disc !== on.disc)) return null
    // Twice in two formats is one track, and otherwise the count begins again.
    if (at.has(n) && !sameTitle(ownTitle(at.get(n)), ownTitle(item))) return null
    const said = agrees(item, release, placeAt(discs, n))
    if (said === false) return null
    confirmed ||= said === true
    at.set(n, item)
  }
  const there = new Set([...at.keys()].map(n => discOfNumber(discs, n)))
  const wanted = [...there].reduce((n, d) => n + d.tracks.length, 0)
  return at.has(total) && at.size * 2 >= wanted ? { confirmed } : null
}

// The track a file is by its number over all discs, or null where it is not known to be
// one. One that is called "2-01" and has the number 6 in its tags says so by itself.
function placeThrough(item, folder, release) {
  if (item.track == null) return null
  const discs = discsOf(release)
  if (discs.length < 2) return null
  const filed = item.tags?.track != null ? filedAs(item, discs) : null
  if (filed != null && discOfNumber(discs, filed).before > 0) {
    const placed = placeAt(discs, filed)
    return objects(item, release, placed) ? null : placed
  }
  if (!folder) return null
  folder.through ??= new Map()
  if (!folder.through.has(release.releaseId)) folder.through.set(release.releaseId, runsThrough(folder, release))
  const runs = folder.through.get(release.releaseId)
  return runs && { ...placeAt(discs, filedAs(item, discs) ?? item.track), ...(runs.confirmed ? {} : { discAssumed: true }) }
}

module.exports = { placeThrough }
