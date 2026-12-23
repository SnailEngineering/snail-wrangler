const path = require('path')

// The folders no scan looks in, for every media type: the ones a NAS or an
// operating system keeps for itself, and hidden ones.
//
// A Synology puts `@eaDir` in every folder it has indexed, and in it a folder
// named after each file: `@eaDir/heat.mkv/`. A recycle bin or a snapshot holds
// whole copies of the library, and an item found in one would be offered as a
// duplicate, or moved out of it.
//
// Whole names only, and only folders. "Lost + Found" and "Recycle" are albums.
const SYSTEM_FOLDERS = new Set([
  '@eadir', '#recycle', '#snapshot',                      // Synology
  '.@__thumb', '@recycle', '@recently-snapshot',          // QNAP
  '$recycle.bin', 'system volume information',            // Windows
])

// `lost+found` is made in lower case, always; an album need not be.
const isSystemFolder = name => name === 'lost+found' || SYSTEM_FOLDERS.has(name.toLowerCase())

// `.DS_Store`, `._Heat.mkv`, `.Trashes`. More than one dot is a title:
// `...And Justice for All`.
const isHidden = name => name.startsWith('.') && !name.startsWith('..')

const isIgnoredFolder = name => isHidden(name) || isSystemFolder(name)

// Whether a path relative to a library's root is, or is inside, a system folder.
// Answers that folder's name. A scan stored before these were ignored may hold
// such paths, and metadata may spell out a new one.
const systemFolderIn = rel => rel.split(path.sep).find(isSystemFolder) ?? null

// A directory listing as a scan sees it. Everything that reads folders to
// decide what an item is goes through this; the executor does not, and must
// see what is really there before it calls a folder empty.
const visible = entries => entries.filter(e => !(e.isDirectory() && isIgnoredFolder(e.name)))

module.exports = { isSystemFolder, isHidden, isIgnoredFolder, systemFolderIn, visible }
