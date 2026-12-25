const path = require('path')
const { mapPool } = require('../../pool')
const { sameTitle } = require('../../match')
const { readTags, empty: noTags, NO_TAGS } = require('./tags')
const { parseTrackName } = require('./track')
const { parseAlbumFolder, discFromAlbum, isLive, isRemaster, isBoxSet } = require('./folder-name')
const { albumKeyOf, artistFolderOf } = require('./detect')
const { tracksNeeded } = require('./pressing')
const { mainArtists, withArtist } = require('./credits')
const { mixture, looseKey, withOwnVolume } = require('./loose')

// The single most notable thing about a track, answered from its tags, its
// name and its place. What the provider later disagrees with is an issue, not
// a classification.
//
// Classification for music is an *album*-level question wearing a track's
// clothes. Whether a record is a compilation, a box set or a live album is not
// visible in one track; it is visible in twenty of them sitting in one folder
// agreeing or disagreeing about who they are by. So the tracks are grouped by
// the folder they share before any of them is classified.

// How many tag reads are in flight at once. Local file I/O over a mount that
// may be a NAS: one at a time wastes the round trip, and a hundred at once
// makes the mount the bottleneck instead of the disk. Unrelated to a
// provider's rate limit, which is one request at a time and lives in the
// provider's client.
const TAG_READ_CONCURRENCY = 8

// What a folder full of "Various Artists" is called, in every language of
// tagging convention anyone uses.
const VARIOUS_RE = /^(?:various(?:\s+artists)?|va|v\.?a\.?|compilation|soundtrack|ost|divers?\s+artistes|verschiedene)$/i

const distinct = values => [...new Set(values.filter(Boolean))]

// The one value a group agrees on, or null when it does not agree. An album
// whose tracks name three different album artists has not told us who it is
// by; it has told us it is a compilation.
function agreed(values) {
  const seen = distinct(values)
  return seen.length === 1 ? seen[0] : null
}

// The disc a track is on, or null where nothing says. An album folder's "(Disc 2)"
// is left alone where the tags have it in the album's name as well: that is a
// record its owner keeps as one of its own.
function discOf({ tags, folderDisc, albumDisc, folderName }) {
  const fromAlbum = discFromAlbum(tags?.album) == null ? albumDisc : null
  return tags?.disc ?? folderDisc ?? fromAlbum ?? parseTrackName(folderName).disc ?? null
}

// Whose folder it is in, where that is who most of the tracks are by: a song that is
// somebody else's does not make an artist's record a compilation.
function byItsFolder(tracks, artists) {
  const folder = artistFolderOf(tracks[0])
  const artist = artists.find(name => sameTitle(name, folder))
  if (!artist) return null
  const theirs = tracks.filter(({ tags }) => tags?.artist && mainArtists([artist, tags.artist]).length === 1)
  return theirs.length * 2 > tracks.length ? artist : null
}

// What a folder of tracks amounts to. Everything here is decided once per
// album and copied onto each of its tracks, which is also what makes one
// provider lookup do for all of them.
//
// `all` is the record's tracks where its discs have a folder each, side by side: they
// are one pressing, and have to be found to be. `loose` is an album whose folder is not
// its own, and says nothing of it: see loose.js.
function summarise(tracks, all = tracks, { loose = false } = {}) {
  const tags = tracks.map(t => t.tags ?? NO_TAGS)
  const folderName = loose ? '' : tracks[0]?.albumFolder ?? ''
  const parsed = parseAlbumFolder(folderName)

  const taggedAlbumArtist = agreed(tags.map(t => t.albumArtist))
  const trackArtists = distinct(tags.map(t => t.artist))
  const main = mainArtists(trackArtists)
  const compilationFlag = tags.some(t => t.compilation)

  // Who the record is by. The tags agreeing is the strongest answer; the
  // folder above is the next; and tracks that cannot agree between themselves
  // are what "Various Artists" means.
  let albumArtist = taggedAlbumArtist
  let various = compilationFlag || (albumArtist ? VARIOUS_RE.test(albumArtist) : false)
  if (!albumArtist) {
    // Filed under one of the names they have, guest and all, it is where it should be.
    if (main.length === 1) albumArtist = trackArtists.find(name => sameTitle(name, artistFolderOf(tracks[0]))) ?? main[0]
    else if (byItsFolder(tracks, main)) albumArtist = byItsFolder(tracks, main)
    else if (trackArtists.length >= (loose ? 2 : 3)) { albumArtist = 'Various Artists'; various = true }
  }
  if (various) albumArtist = 'Various Artists'
  if (!albumArtist) albumArtist = artistFolderOf(tracks[0]) ?? null

  const discs = tracks.map(discOf)
  const discTotal = Math.max(
    1,
    ...tags.map(t => t.discTotal ?? 0),
    ...discs.map(d => d ?? 0),
    // Disc one of a set is one of a set, whichever folder says so.
    tracks.some((t, i) => t.discFolder || (t.albumDisc != null && discs[i] === t.albumDisc && t.tags?.disc == null)) ? 2 : 0
  )

  // What the tags call the record, where they agree. Used for the qualities
  // below as well as the name: a folder called "Nevermind" whose tags all say
  // "Nevermind (Remastered)" is a remaster, and the folder is what is wrong.
  const taggedAlbum = agreed(tags.map(t => t.album)) ?? (loose ? tags[0].album : null)

  return {
    albumArtist,
    album: taggedAlbum ?? parsed.album ?? folderName,
    // The only folder there is, which has been taken for the artist's as well. Something to
    // search by, and no more.
    ...(!taggedAlbum && !loose && albumKeyOf(tracks[0]).split(path.sep).length < 2 ? { guessed: true } : {}),
    year: agreed(tags.map(t => t.year)) ?? parsed.year ?? null,
    edition: parsed.edition ?? null,
    releaseId: agreed(tags.map(t => t.releaseId)),
    variousArtists: various,
    discTotal,
    multiDisc: discTotal > 1,
    // A box set is a disc folder inside something that says it is a collection
    // rather than a record — the shape is identical to a two-disc album and
    // only the name tells them apart.
    boxSet: isBoxSet(folderName) || tracks.some(t => isBoxSet(t.segments?.[0] ?? '')),
    live: isLive(folderName) || (!!taggedAlbum && isLive(taggedAlbum)),
    remaster: isRemaster(folderName) || (!!taggedAlbum && isRemaster(taggedAlbum)),
    untagged: tags.every(noTags),
    trackCount: tracks.length,
    needed: tracksNeeded(all.map(track => {
      const { track: number, disc, trackTitle } = numbering(track)
      return { track: number, disc, title: trackTitle, total: track.tags?.trackTotal, folderName: track.folderName }
    })),
  }
}

// What "Record (Disc 1)" and "Record (Disc 2)" share. Not where the tags have the disc
// in the album's name as well: see `discOf`.
function setOf(key, tracks) {
  const [first] = tracks
  if (first.albumDisc == null || tracks.some(t => discFromAlbum(t.tags?.album) != null)) return key
  return JSON.stringify([key.slice(0, key.length - first.albumFolder.length), parseAlbumFolder(first.albumFolder).album.toLowerCase()])
}

// Which track this is: the tags first, then the folder and the file name.
// Never invented — a track with no number cannot be put in order, and putting
// it in the wrong place is worse than leaving it alone.
function numbering(item) {
  const fromName = parseTrackName(item.folderName)
  return {
    track: item.tags?.track ?? fromName.track ?? null,
    disc: discOf(item),
    trackTitle: item.tags?.title || fromName.title || '',
  }
}

function classify(item, album) {
  if (item.track == null) return 'unnumbered'
  // Nothing above it names a record: the track is loose in an artist folder,
  // or one level below the root with no album folder of its own.
  if ((item.depth ?? 0) < 2) return 'no_album_folder'
  // How much is known comes before what kind of record it is: an untagged
  // track is placed from its path alone, which is the guess worth flagging.
  if (album.untagged) return 'untagged'
  if (album.boxSet) return 'box_set'
  if (album.multiDisc) return 'multi_disc'
  if (album.variousArtists) return 'various_artists'
  if (album.live) return 'live'
  if (album.remaster) return 'remaster'
  return 'clean'
}

// Read every track's tags, work out what each album is, and label each track.
//
// This is the one `classifyAll` that does real work rather than pattern
// matching, and the one reason the hook is awaited: eighteen thousand file
// reads are the scan, not a step after it.
async function classifyAll(items, { onProgress, isCancelled, concurrency = TAG_READ_CONCURRENCY } = {}) {
  const read = await mapPool(items, concurrency, async item => {
    const { tags, error } = await readTags(item.path)
    return withOwnVolume({ ...item, tags, tagError: error })
  }, {
    onProgress: (done, total) => onProgress?.({ phase: 'tags', done, total }),
    isCancelled,
  })

  const byFolder = Map.groupBy(read, albumKeyOf)
  const groups = new Map()
  const keys = new Map()
  const loose = new Set()
  const inDoubt = new Set()
  const tagged = read.map(item => {
    const tracks = byFolder.get(albumKeyOf(item))
    return item.tags?.slashed ? withArtist(item, tracks.map(t => t.tags).filter(Boolean)) : item
  })
  for (const [folder, tracks] of Map.groupBy(tagged, albumKeyOf)) {
    const mixed = mixture(tracks)
    for (const item of tracks) {
      const own = mixed?.apart ? looseKey(item) : null
      const key = own ? `${folder}\0${own}` : folder
      if (own) loose.add(key)
      if (mixed?.inDoubt) inDoubt.add(key)
      keys.set(item, key)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(item)
    }
  }

  const sets = new Map()
  for (const [key, tracks] of groups) {
    const set = loose.has(key) ? key : setOf(key, tracks)
    sets.set(set, [...(sets.get(set) ?? []), ...tracks])
  }

  const albums = new Map()
  for (const [key, tracks] of groups) albums.set(key, loose.has(key) ? summarise(tracks, tracks, { loose: true }) : summarise(tracks, sets.get(setOf(key, tracks))))

  for (const key of inDoubt) albums.get(key).inDoubt = true

  return tagged.map(item => {
    const albumKey = keys.get(item)
    const album = albums.get(albumKey)
    const placed = { ...item, albumKey, album, ...numbering(item) }
    return { ...placed, classification: classify(placed, album) }
  })
}

module.exports = {
  classifyAll, classify, summarise, numbering, agreed,
  VARIOUS_RE, TAG_READ_CONCURRENCY,
}
