const { discFromAlbum, isDiscFolder, parseAlbumFolder } = require('./folder-name')
const { hasRoom, standsUnchallenged } = require('./pressing')

// The pressing an album has already, from an earlier scan.
//
// Which pressing a record is, is settled for the album and not for each track. Asked
// one by one, a file that was added would be given what is chosen today and the rest
// would keep what was chosen then: one folder on two pressings, and split in two by
// the move.

// The album a track is of, from where it is and what the album is called. The folders
// of one set, "First Record (Disc 1)" and "(Disc 2)", are one album, as they are to
// the classifier; not where the tags have the disc in the album's name as well.
function keyOf(segments, album) {
  const above = segments.slice(0, -1)
  if (above.length > 1 && isDiscFolder(above.at(-1), album)) above.pop()
  const folder = above.pop() ?? ''
  const disc = discFromAlbum(folder) != null
  return JSON.stringify([...above, disc, disc ? parseAlbumFolder(folder).album.toLowerCase() : folder, album ?? ''])
}

// Every album of a scan, by its key. `tracks` are what is to be looked up, each with
// the match it had, and `copied` is what the scan took over from the last one as it was.
function albumsOf({ tracks, copied = [] }) {
  const albums = new Map()
  const at = key => {
    if (!albums.has(key)) albums.set(key, { releases: new Map(), fresh: false })
    return albums.get(key)
  }
  const count = (album, metadata, settled) => {
    if (metadata?.source !== 'musicbrainz' || !metadata.releaseId) return
    const { releases } = album
    const had = releases.get(metadata.releaseId) ?? { metadata, files: 0, settled: false }
    had.files++
    had.settled ||= settled
    // One that a version which chooses has looked at says whether it fits.
    if (had.metadata.fits === undefined) had.metadata = metadata
    releases.set(metadata.releaseId, had)
  }
  for (const { item, metadata } of tracks) {
    const album = at(keyOf(item.segments, item.album?.album))
    if (!metadata) album.fresh = true
    count(album, metadata, false)
  }
  for (const { segments, name, metadata } of copied) count(at(keyOf(segments, name)), metadata, true)
  return albums
}

const albumIn = (scan, item) => (item.segments && scan?.albums?.get(keyOf(item.segments, item.album?.album))) || null

// Whether what the album is matched to may stay. With a file added, one that never had
// room for them all is looked at again.
function mayStay(item, metadata, fresh) {
  if (metadata.fits === undefined) return standsUnchallenged(item, metadata)
  return hasRoom(item, metadata) || (!metadata.fits && !fresh)
}

// The release the whole album is to be on, or null where one has to be chosen. The one
// most of its files are on comes first. Files this scan does not look up stay on theirs
// whatever it is, so there the rest join them, and a scan of everything sorts it out.
function ownPressing(item, album) {
  if (album.own === undefined) {
    const listed = [...album.releases].map(([releaseId, had]) => ({ releaseId, ...had }))
      .sort((a, b) => b.settled - a.settled || b.files - a.files || (a.releaseId < b.releaseId ? -1 : 1))
    album.own = listed.find(had => had.settled || mayStay(item, had.metadata, album.fresh)) ?? null
  }
  return album.own
}

// What the album is called there. An earlier version may have worded it otherwise than
// it would be now, and a file that joins it goes by what the others have.
const wording = ({ albumArtist, album, edition, year }) => ({ albumArtist, album, edition: edition ?? null, year: year ?? null })

// Whether a track is matched as its album is.
function isOnOwn(item, metadata, album) {
  const own = ownPressing(item, album)
  return own?.releaseId === metadata.releaseId && JSON.stringify(wording(own.metadata)) === JSON.stringify(wording(metadata))
}

module.exports = { keyOf, albumsOf, albumIn, ownPressing, isOnOwn, wording }
