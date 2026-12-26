const fsp = require('fs/promises')
const path = require('path')
const { isInsideRoot } = require('./paths')
const { fold, sameEntry } = require('./spelling')
const { isOsJunk } = require('./os-junk')
const { isIgnoredFolder } = require('./ignored')
const { isDump } = require('./dump')
const { mapPool } = require('./pool')

// Where items are files, what else is in the folder they leave: an album's cover and its
// `.cue`, a show's `tvshow.nfo`, a season's `Subs/`. They follow, under the names they
// have, once nothing the app knows of stays in that folder and it is plain where it all
// went. They are never put over anything, and what cannot follow stays where it is.
//
// A type whose items are files says so with `follow`:
//   place(name, folder, { item, above })  where something in a folder that holds items
//                                         goes: `item` is the folder the items go to and
//                                         `above` the one over it. Null leaves it.
//   isOf(folder, above)                   whether a folder of albums or seasons is what the
//                                         one they go to is, where it may be something else.
//   isPart(folder)                        a folder that is only a part of the one it is
//                                         in, as a disc is of an album.

const AT_ONCE = 8

// As much a dumping ground for what is left in it, though a folder of either name may be
// an album: see dump.js.
const ALSO_DUMP = /^(?:complete(?:d)?|torrents?|various|(?:my |new )(?:downloads?|torrents?))$/i

// The one folder all of these are, or null.
function only(dirs) {
  const [first] = dirs
  return first != null && dirs.every(dir => dir != null && dir.normalize('NFC') === first.normalize('NFC')) ? first : null
}

// `moves` is [{ from, to, files }], `files` being every path that goes with the item, and
// `known` every item there is, by full path. Answers `{ moves, kept }`: each
// [{ from, to, kind, of }], `of` being the items it follows, and `kept` with a `reason`.
async function planFollowers({ root, moves, known, follow }) {
  if (!follow || moves.length === 0) return { moves: [], kept: [] }
  const top = path.resolve(root)
  const above = function* (p) {
    for (let dir = path.dirname(p); isInsideRoot(dir, root) && path.resolve(dir) !== top; dir = path.dirname(dir)) yield dir
  }

  // Every folder that an item leaves, or something under it does.
  const folders = new Map()
  for (const move of moves) {
    for (const dir of above(move.from)) {
      if (!folders.has(dir)) folders.set(dir, { dir, moves: [], direct: false, below: [], stays: false })
      const folder = folders.get(dir)
      folder.moves.push(move)
      if (dir === path.dirname(move.from)) folder.direct = true
      if (isInsideRoot(move.to, dir)) folder.stays = true
    }
  }
  const leaving = new Set(moves.map(move => move.from))
  for (const item of known) {
    if (leaving.has(item)) continue
    for (const dir of above(item)) if (folders.has(dir)) folders.get(dir).stays = true
  }
  for (const folder of folders.values()) folders.get(path.dirname(folder.dir))?.below.push(folder)

  const isPart = folder => !!follow.isPart?.(path.basename(folder.dir))
  const levelOf = folder => {
    const deeper = folder.below.filter(one => !isPart(one))
    return deeper.length === 0 ? 0 : 1 + Math.max(...deeper.map(levelOf))
  }
  const over = dir => (path.resolve(path.dirname(dir)) === top ? dir : path.dirname(dir))

  const wanted = [...folders.values()].flatMap(folder => {
    const name = path.basename(folder.dir)
    const level = levelOf(folder)
    // Above an artist or a show is a shelf of somebody's own.
    if (folder.stays || level > 1 || isDump(name) || ALSO_DUMP.test(name)) return []
    // An artist's folder, or a shelf that has only the one album on it?
    if (level === 1 && follow.isOf && !folder.moves.every(move => follow.isOf(name, path.basename(over(path.dirname(move.to)))))) return []
    const places = folder.moves.map(move => path.dirname(move.to))
    // An item that goes straight into the library has no folder for anything to follow it to.
    if (places.some(dir => path.resolve(dir) === top)) return []
    const goes = { item: only(places), above: only(places.map(over)) }
    if (!goes.item && !goes.above) return []
    return [{ ...folder, placeOf: entry => (level === 1 ? goes.above : follow.place(entry, name, goes)) }]
  })

  const own = new Set(moves.flatMap(move => [move.from, ...move.files]))
  const found = await mapPool(wanted, AT_ONCE, async folder => {
    let entries
    // One that cannot be read keeps what is in it.
    try { entries = await fsp.readdir(folder.dir, { withFileTypes: true }) } catch { return [] }
    return entries.flatMap(e => {
      const from = path.join(folder.dir, e.name)
      // `moves.log` is of a library that is inside this one.
      if (own.has(from) || folders.has(from) || isOsJunk(e.name) || e.name === 'moves.log') return []
      if (!e.isFile() && !(e.isDirectory() && !isIgnoredFolder(e.name))) return []
      const place = folder.placeOf(e.name)
      if (!place || path.resolve(place) === path.resolve(folder.dir) || sameEntry(place, folder.dir)) return []
      return [{ from, to: path.join(place, e.name), kind: e.isFile() ? 'file' : 'folder', of: folder.moves.map(move => move.from) }]
    })
  })

  // In one order, whichever folder was read first: of two that have a cover, one goes.
  const all = found.flat().sort((a, b) => (a.from < b.from ? -1 : 1))
  const there = await mapPool(all, AT_ONCE, async ({ from, to }) => {
    try { await fsp.lstat(to) } catch (err) { return err.code !== 'ENOENT' && err.code !== 'ENOTDIR' }
    return !sameEntry(from, to)
  })
  const taken = new Set(moves.flatMap(move => move.arrives ?? [move.to]).map(fold))
  const plan = { moves: [], kept: [] }
  all.forEach((one, i) => {
    if (there[i] || taken.has(fold(one.to))) {
      plan.kept.push({ ...one, reason: `there is a ${path.basename(one.to)} where it would go` })
      return
    }
    taken.add(fold(one.to))
    plan.moves.push(one)
  })
  return plan
}

module.exports = { planFollowers }
