const fsp = require('fs/promises')
const path = require('path')
const { isHidden, isSystemFolder } = require('./ignored')
const { mapPool } = require('./pool')

// Files an OS leaves in a folder on its own account: Finder's view settings
// and AppleDouble resource forks (routine on a NAS browsed from a Mac), and
// Explorer's thumbnail cache and folder settings. Nobody put them there, and
// nobody would miss them.
const OS_JUNK = new Set(['.ds_store', 'thumbs.db', 'ehthumbs.db', 'desktop.ini', '.localized'])
const isAppleDouble = name => name.startsWith('._')
const isOsJunk = name => OS_JUNK.has(name.toLowerCase()) || isAppleDouble(name)

// What it is listed under: every `._*` is one kind of file.
const kindOf = name => (isAppleDouble(name) ? '._*' : [...OS_JUNK].find(known => known === name.toLowerCase()))

// How many files are looked at, or folders read, at once.
const AT_ONCE = 8

const APPLE_DOUBLE = Buffer.from([0x00, 0x05, 0x16, 0x07])

// `._` is also how somebody could begin a name of their own, so one of those is only
// what it looks like if it says so itself, or has nothing in it.
async function saysItIs(file) {
  const handle = await fsp.open(file, 'r')
  try {
    const head = Buffer.alloc(4)
    const { bytesRead } = await handle.read(head, 0, 4, 0)
    return bytesRead === 0 || head.equals(APPLE_DOUBLE)
  } finally {
    await handle.close()
  }
}

// The size of a file that may be deleted as junk, or null for anything else: a
// folder, a link, a file only named like one, or one that cannot be looked at.
async function junkSize(file) {
  const name = path.basename(file)
  if (!isOsJunk(name)) return null
  try {
    const stat = await fsp.lstat(file)
    if (!stat.isFile()) return null
    return isAppleDouble(name) && !(await saysItIs(file)) ? null : stat.size
  } catch {
    return null
  }
}

// Every such file in a library, by its path relative to the root. Unlike a scan it
// looks inside items, and however deep they go. Hidden folders and the NAS's own are
// left alone, and links are not followed.
//
// `unread` is how many folders could not be read. The root is not one of them: that
// throws, since a share that is not mounted must not read as a tidy library.
async function findJunk(root, { onProgress, isCancelled = () => false } = {}) {
  const named = []
  let unread = 0
  let visited = 0
  let level = ['']
  while (level.length > 0 && !isCancelled()) {
    const below = []
    await mapPool(level, AT_ONCE, async rel => {
      let entries
      try {
        entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true })
      } catch (err) {
        if (rel === '') throw err
        unread++
        return
      }
      for (const e of entries) {
        const at = path.join(rel, e.name)
        if (e.isDirectory()) {
          if (!isHidden(e.name) && !isSystemFolder(e.name)) below.push(at)
        } else if (e.isFile() && isOsJunk(e.name)) named.push(at)
      }
      onProgress?.({ visited: ++visited, found: named.length })
    }, { isCancelled })
    level = below
  }
  const sizes = await mapPool(named, AT_ONCE, async rel => ({ rel, size: await junkSize(path.join(root, rel)) }), { isCancelled })
  const files = sizes.filter(f => f.size !== null).sort((a, b) => (a.rel < b.rel ? -1 : 1))
  return { files, unread }
}

module.exports = { isOsJunk, kindOf, junkSize, findJunk }
