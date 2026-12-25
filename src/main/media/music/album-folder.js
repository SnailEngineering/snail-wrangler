const path = require('path')
const { render } = require('../../templates')
const { complete: tagsComplete } = require('./tags')
const { parseAlbumFolder, isDiscFolder } = require('./folder-name')
const { withoutEdition } = require('./pressing')
const { sameTitle } = require('./title')
const { keyOf, wording } = require('./own-pressing')
const { TOKENS, DEFAULT_PATTERN } = require('./layout')

// What an album's folder is called, once for all of its files.
//
// A file that knows everything about itself is filed from its tags, one that does not
// from the release, and one the release has no track for from its tags again. Each for
// itself, they would be sent to "First Record" and "1973 - First Record", and the album
// would be parted by the move. Files that all know everything are alike as it is, and
// nothing is asked about them.

const needsNobody = item => tagsComplete(item.tags) && item.track != null

// --- whether a file is of the album ------------------------------------------

const plainName = name => withoutEdition(parseAlbumFolder(name).album || name)
const sameAlbum = (a, b) => sameTitle(a, b) || sameTitle(plainName(a), plainName(b))

const VARIOUS = 'Various Artists'
const artistKey = name => ` ${String(name ?? '').toLowerCase().replace(/^the\s+|,\s*the$/g, '').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim()} `
// "The Examples feat. Dee Jay" is them too.
const sameArtist = (a, b) => sameTitle(a, b) || artistKey(a).startsWith(artistKey(b)) || artistKey(b).startsWith(artistKey(a))

// Whether a file's own tags say that it is of another album than its folder, or by
// somebody else. It is filed as it was, by itself.
function saysAnother({ tags, album, albumFolder }) {
  if (tags?.album && ![album?.album, albumFolder].some(name => name && sameAlbum(tags.album, name))) return true
  const by = album?.albumArtist
  if (!by || by === VARIOUS) return false
  const says = tags?.albumArtist ?? tags?.artist
  return !!says && !sameArtist(says, by)
}

// Whether the album or the artist in a file's tags is not the release's: an id that
// somebody pasted, or that came along with a copied tag. Several artists are no one's.
function isOfAnother({ tags }, { album, albumArtist }) {
  if (tags?.album && album && !sameAlbum(tags.album, album)) return true
  return !!tags?.albumArtist && !!albumArtist && ![tags.albumArtist, albumArtist].includes(VARIOUS) && !sameArtist(tags.albumArtist, albumArtist)
}

// --- the albums of a scan ------------------------------------------------------

const text = said => JSON.stringify(said)
const mostCommon = list => {
  const times = new Map()
  for (const said of list) times.set(text(said), (times.get(text(said)) ?? 0) + 1)
  const [best] = [...times].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  return best ? JSON.parse(best[0]) : null
}

// The folder a file's album is in, which a disc's own folder is not.
function folderOf({ segments, album }) {
  const above = segments.slice(0, -1)
  if (above.length > 1 && isDiscFolder(above.at(-1), album?.album)) above.pop()
  return above.join(path.sep)
}

// Every album of a scan that is not of one kind of file only, by its key. `tracks` are
// what is to be looked up, each with the match it had, and `copied` is what the scan took
// over from the last one as it was.
function foldersOf({ tracks, copied = [], pattern }) {
  const all = new Map()
  const add = (item, metadata, settled) => {
    if (!item.segments) return
    const key = keyOf(item.segments, item.album?.album)
    if (!all.has(key)) all.set(key, { files: [], fresh: false })
    const folder = all.get(key)
    if (!metadata) folder.fresh = true
    if (!saysAnother(item)) folder.files.push({ item, metadata, settled })
  }
  for (const { item, metadata } of tracks) add(item, metadata, false)
  for (const { item, metadata } of copied) add(item, metadata, true)

  const folders = new Map()
  for (const [key, { files, fresh }] of all) {
    const asks = files.filter(({ item, settled }) => !settled && !needsNobody(item))
    if (asks.length === 0) continue
    // Two release ids are two pressings, and one folder has no room for both.
    const ids = new Set(files.map(({ item }) => item.tags?.releaseId ?? item.album?.releaseId).filter(Boolean))
    if (ids.size > 1) continue
    const said = files.filter(({ metadata }) => metadata).map(({ metadata }) => wording(metadata))
    const known = files.filter(({ item }) => needsNobody(item))
    const places = new Set(files.map(({ item }) => folderOf(item)))
    folders.set(key, {
      first: asks[0].item,
      files,
      known: known.length > 0,
      releaseId: [...ids][0] ?? null,
      fresh,
      agreed: !fresh && new Set(said.map(text)).size <= 1,
      // As it was, for when nobody can be asked.
      had: mostCommon(said),
      settled: mostCommon(files.filter(({ metadata, settled }) => settled && metadata).map(({ metadata }) => wording(metadata))),
      // What the files that know it say, and whether they are most of the album.
      tagged: mostCommon(known.map(({ item }) => wording(item.album ?? {}))),
      mostlyTagged: known.length * 2 >= files.length,
      at: places.size === 1 ? [...places][0] : null,
      pattern: pattern || DEFAULT_PATTERN,
    })
  }
  return folders
}

const folderIn = (scan, item) => (item.segments && scan?.folders?.get(keyOf(item.segments, item.album?.album)) && !saysAnother(item)
  ? scan.folders.get(keyOf(item.segments, item.album?.album)) : null)

// --- which of two names it is --------------------------------------------------

// The folder a wording makes, or null where the layout can make none of it.
function made({ pattern }, said) {
  try {
    return render(pattern, { ...said, artist: said.albumArtist, disc: null, track: 1, title: 'x' }, { tokens: TOKENS }).slice(0, -1).join(path.sep)
  } catch {
    return null
  }
}

const isThere = (folder, said) => folder.at != null && made(folder, said) === folder.at
// Whether the layout has a year in it that is not known.
const lacksYear = (folder, said) => !said.year && made(folder, said) !== made(folder, { ...said, year: '1000' })

// Whether the tags settle it with nothing asked: the folder is called that already.
const settledByTags = folder => !!folder.tagged && !lacksYear(folder, folder.tagged) && isThere(folder, folder.tagged)

// What the tags say or what the release does. A folder that has either name keeps it. A
// year is better than none, and after that it is what most of the files say.
function chosen(folder, released) {
  const { tagged } = folder
  if (!tagged || settledByTags(folder)) return tagged ?? released
  if (isThere(folder, released) || lacksYear(folder, tagged)) return released
  return folder.mostlyTagged ? tagged : released
}

module.exports = { isOfAnother, foldersOf, folderIn, settledByTags, chosen, needsNobody }
