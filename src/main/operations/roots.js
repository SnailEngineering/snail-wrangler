const fs = require('fs')
const session = require('../session')
const { isHidden, isSystemFolder } = require('../ignored')
const itemsRepo = require('../db/repo/items')

// Whether a library's folder is there, can be read and holds anything.
function createRoots(app) {
  const { db, toRenderer } = app

  // What the add-library flow needs to know about a folder before it will
  // accept it. A root that is already a library is reported, never refused:
  // two media types can legitimately share one, and pointing the flow at a
  // root it already has opens that library instead of forking a second.
  function inspectRoot(rootPath, mediaType) {
    const target = String(rootPath ?? '').trim()
    if (!target) return { ok: false, reason: 'Choose a folder.' }

    try {
      if (!fs.statSync(target).isDirectory()) {
        return { ok: false, reason: 'That path is a file, not a folder.' }
      }
      fs.accessSync(target, fs.constants.R_OK)
    } catch (err) {
      return {
        ok: false,
        reason: err.code === 'ENOENT'
          ? "That folder doesn't exist — if it lives on a NAS, check it is mounted."
          : `That folder can't be read (${err.code}).`,
      }
    }

    const sharing = session.listLibraries(db).filter(l => l.rootPath === target)
    const same = sharing.find(l => l.mediaType === mediaType) ?? null
    return {
      ok: true,
      existing: toRenderer(same),
      alsoHere: sharing.filter(l => l.mediaType !== mediaType).map(toRenderer),
    }
  }

  // Whether there is anything in a folder, hidden files and system folders
  // aside: a `.DS_Store` left in a mount point, or an empty volume's
  // `lost+found`, is not a library. A name in dots, like
  // `...And Justice for All.mkv`, is not hidden. Stops at the first entry.
  function holdsAnything(dir) {
    const handle = fs.opendirSync(dir)
    try {
      for (let e = handle.readSync(); e; e = handle.readSync()) {
        if (!isHidden(e.name) && !(e.isDirectory() && isSystemFolder(e.name))) return true
      }
      return false
    } finally {
      handle.closeSync()
    }
  }

  // A share that is not mounted walks as an empty library, and storing that
  // scan reads as "Clean" and loses every approval. An empty folder is only
  // suspicious where the last scan found something: a new library may well be
  // empty, and discarding the scan is how the user says this one really is.
  function assertRootAvailable(library, { expectContents }) {
    const refuse = reason => { throw new Error(`"${library.name}" was not scanned. ${reason}`) }
    const check = inspectRoot(library.rootPath, library.mediaType)
    if (!check.ok) refuse(check.reason)
    let holds
    try { holds = holdsAnything(library.rootPath) } catch (err) { refuse(`Its folder can't be read (${err.code}).`) }
    if (expectContents && !holds) {
      refuse('Its folder is empty, but it held items before. If it lives on a NAS, check it is mounted. If it really is empty now, use "Discard current scan" in library settings, then scan again.')
    }
  }

  const heldItemsIn = scan => !!scan && itemsRepo.countForScan(db, scan.id) > 0

  return { inspectRoot, assertRootAvailable, heldItemsIn }
}

module.exports = { createRoots }
