const { parseTrackName } = require('./track')
const { parseAlbumFolder, isBoxSet, statesVolume, VOLUME_FOLDER_RE } = require('./folder-name')
const { withoutEdition } = require('./pressing')
const { similarity } = require('../../match')

// The files of a folder that is no album: "Unsorted", with a track of this record and
// two of that. What each file's tags say is the truth there, and the folder's name is
// nobody's.
//
// Everywhere else the folder is what holds an album together, and a file whose tags
// say otherwise is a stray in it, or was picked for it: "My Best Of" is an album of its
// owner's. So a folder is only taken apart where its files are of several albums and it
// is called what a dumping ground is, or is an artist's own. One that could be either
// stays whole and is for a person.

const compact = name => String(name ?? '').normalize('NFKC').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim()
// Without what is said of the pressing, or of the disc.
const plain = name => compact(withoutEdition(parseAlbumFolder(name).album || name)).replace(/\s(?:cd|disc|disk) ?\d{1,2}$/, '')

const startsAs = (a, b) => !!a && !!b && `${a} `.startsWith(`${b} `)
const withoutThe = name => compact(name).replace(/^the /, '')
const digits = name => (name.match(/\d+/g) ?? []).join()
const alike = (a, b) => startsAs(a, b) || startsAs(b, a) || similarity(a, b) >= 0.8

const VARIOUS_RE = /^(?:various(?: artists)?|va|compilations?|soundtracks?)$/

function isFiled(first, artists) {
  const above = first.segments.slice(0, -1)
  if (above.length < 2) return false
  const by = compact(above[0])
  if (VARIOUS_RE.test(by)) return true
  return !!parseAlbumFolder(first.albumFolder).year && artists.length > 0 && artists.every(artist => alike(withoutThe(artist), withoutThe(by)))
}

const DUMP_RE = /^(?:(?:my )?(?:unsorted|unfiled|uncategori[sz]ed|misc|miscellaneous|downloads?|downloaded|incoming|inbox|te?mp|to sort|to be sorted|sort(?: me| later| this)?|loose|unknown(?: albums?| artists?)?|no album)(?: (?:music|songs|tracks|files|mp3s?|albums?))?|(?:new|untitled) folder(?: \d+)?)$/

// One name in several spellings: "The Dark Lamp" and "Dark Lamp". "Lamps 1" and
// "Lamps 2" are two.
const isOneAlbum = albums => albums.every(name => digits(name) === digits(albums[0]) &&
  (withoutThe(name) === withoutThe(albums[0]) || similarity(name, albums[0]) >= 0.9))

// Files that are numbered from one, on each disc there is, as they are where somebody
// put them in order. Not where the tags have the numbers of the albums they are from:
// those would be written over the order.
function isInOrder(tracks) {
  const names = tracks.map(t => ({ ...parseTrackName(t.folderName), tagged: t.tags?.track }))
  if (names.some(name => name.tagged != null && name.tagged !== name.track)) return false
  const discs = Map.groupBy(names, name => name.disc ?? 1)
  return [...discs.values()].every(names => {
    const numbers = new Set(names.map(name => name.track))
    return numbers.size === names.length && names.every((_, i) => numbers.has(i + 1))
  })
}

// What a folder is whose tracks are of several albums that have nothing to do with it:
// `apart` where each belongs to its own, `inDoubt` where that, or that it stays whole,
// is not to be taken for safe. Null for an album.
function mixture(tracks) {
  const [first] = tracks
  const albums = [...new Set(tracks.map(t => plain(t.tags?.album)).filter(Boolean))]
  if (albums.length < 2 || isOneAlbum(albums) || isBoxSet(first.albumFolder)) return null
  // The discs of one set, whatever each is called.
  if (tracks.some(t => t.discFolder && !VOLUME_FOLDER_RE.test(t.discFolder))) return null
  const artists = tracks.map(t => t.tags?.albumArtist ?? t.tags?.artist).filter(Boolean)
  if (isFiled(first, artists)) return null
  // An artist's own folder is no album, though a record may be called after them.
  const folder = plain(first.albumFolder)
  const isArtist = first.segments.length === 2 && artists.some(artist => compact(artist) === folder)
  if (isArtist || DUMP_RE.test(compact(first.albumFolder))) return { apart: true, inDoubt: isArtist && isInOrder(tracks) }
  return albums.some(album => alike(album, folder)) || isInOrder(tracks) ? null : { apart: false, inDoubt: true }
}

// What tells the albums of such a folder apart, or null for a file that names none.
function looseKey({ tags }) {
  if (!compact(tags?.album)) return null
  return JSON.stringify([withoutThe(tags.album), withoutThe(tags.albumArtist)])
}

// "Vol. 1" is the first disc of a set, but not where that is what the album is called,
// or how its name ends: then it is a record of its own.
function withOwnVolume(item) {
  if (!item.discFolder || !statesVolume(item.tags?.album, item.discFolder)) return item
  return { ...item, albumFolder: item.discFolder, discFolder: null, folderDisc: null }
}

module.exports = { mixture, looseKey, withOwnVolume }
