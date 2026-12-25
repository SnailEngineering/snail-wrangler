const fsp = require('fs/promises')
const path = require('path')
const { isHidden } = require('../../ignored')
const { imageSize } = require('../../image-size')
const { mapPool } = require('../../pool')
const { readPictures } = require('./tags')

// What art each album has: inside its tracks, as an image file beside them, or neither.
// This only reads. What it finds is for the owner to look over.

// The shorter side, in pixels, from which a cover is good enough to keep.
const GOOD = 500

const IMAGE_RE = /\.(?:jpe?g|png|gif|bmp|webp)$/i
// What a cover is called by the players and rippers that write one: Windows Media Player's
// are `AlbumArtSmall.jpg` and `AlbumArt_{…}_Large.jpg`. Any other image may be a scan of
// the booklet, and is counted and never judged.
const COVER_RE = /^(?:cover|folder|front|albumart(?:small|_\{.*\}_(?:small|large))?)$/i

const isImage = name => !isHidden(name) && IMAGE_RE.test(name)
const isCover = name => isImage(name) && COVER_RE.test(path.parse(name).name)

const AT_ONCE = 8
const shorter = size => (size ? Math.min(size.width, size.height) : null)
const largest = sides => sides.reduce((best, side) => Math.max(best, side ?? 0), 0) || null

// The folder an album is in. A disc's folder is part of the album's.
const albumDir = item => (item.discFolder ? path.dirname(path.dirname(item.relativePath)) : path.dirname(item.relativePath))

// Which of these an album is. `inside` is the art every track has, by the track where it
// is smallest, and null where one has none; `some` the largest in any track; `file` the
// largest cover beside them. `unsure` says that something there could not be measured.
//
//   redundant  the image file is poor, and every track has good art inside
//   good       good art inside every track, or in a good image file
//   partial    good art, but only inside some of the tracks
//   poor       there is art, and none of it is good
//   none       there is none
//   unknown    it could not be told
function verdict({ inside, some, file, hasFile, unsure }) {
  if (inside >= GOOD) return hasFile && file !== null && file < GOOD ? 'redundant' : 'good'
  if (file >= GOOD) return 'good'
  if (unsure) return 'unknown'
  if (some >= GOOD) return 'partial'
  return some === null && !hasFile ? 'none' : 'poor'
}

// `items` are the tracks a walk of the library found.
async function surveyArt(root, items, { onProgress, isCancelled = () => false } = {}) {
  const albums = new Map()
  for (const item of items) {
    const dir = albumDir(item)
    if (!albums.has(dir)) albums.set(dir, { dir, folders: new Set([dir]), tracks: [] })
    const album = albums.get(dir)
    album.folders.add(path.dirname(item.relativePath))
    album.tracks.push(item.relativePath)
  }

  // The largest picture in each track: a side, null for none, or that it cannot be told.
  const inTracks = new Map()
  await mapPool(items, AT_ONCE, async ({ relativePath }) => {
    const { pictures, error } = await readPictures(path.join(root, relativePath))
    const sides = pictures.map(data => shorter(imageSize(data)))
    inTracks.set(relativePath, { side: largest(sides), unsure: !!error || (pictures.length > 0 && !largest(sides)) })
  }, { onProgress: (done, total) => onProgress?.({ done, total }), isCancelled })
  if (isCancelled()) return null

  const found = await mapPool(albums.values(), AT_ONCE, async ({ dir, folders, tracks }) => {
    const covers = []
    let others = 0
    let unsure = false
    for (const folder of folders) {
      let names = []
      try { names = (await fsp.readdir(path.join(root, folder), { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name) } catch { unsure = true }
      for (const name of names.filter(isImage)) {
        if (!isCover(name)) { others++; continue }
        let size = null
        try { size = imageSize(await fsp.readFile(path.join(root, folder, name))) } catch { /* said below */ }
        if (!size) unsure = true
        covers.push(shorter(size))
      }
    }
    const each = tracks.map(track => inTracks.get(track))
    const withArt = each.filter(t => t.side !== null)
    const inside = withArt.length === each.length ? Math.min(...each.map(t => t.side)) : null
    const some = largest(withArt.map(t => t.side))
    const file = largest(covers)
    return {
      folder: dir, tracks: tracks.length, withArt: withArt.length, inside: inside ?? some, file, covers: covers.length, others,
      group: verdict({ inside, some, file, hasFile: covers.length > 0, unsure: unsure || each.some(t => t.unsure) }),
    }
  }, { isCancelled })
  if (isCancelled()) return null
  return found.sort((a, b) => a.folder.localeCompare(b.folder))
}

module.exports = { surveyArt, verdict, isCover, GOOD }
