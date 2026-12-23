const path = require('path')

// Sanitize a single filesystem path segment. Replaces path separators and
// OS-illegal characters with safe equivalents so metadata from Audnexus
// (titles like "Oathbringer: Book Three", series like "AC/DC") can't escape
// the intended directory or fail on Windows.

const ILLEGAL_REPLACEMENTS = [
  [/[/\\]/g, '-'],         // path separators
  [/:/g, ' -'],            // colons → " -" (reads naturally in titles)
  [/\|/g, '-'],            // pipes
  [/[<>"*?]/g, ''],        // strip the rest of Windows-illegal set
  [/[\x00-\x1f]/g, ''],    // control chars
]

const RESERVED_WIN_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

// `opens` is false for a value that is only part of a name. Dots at the front of
// a whole name hide it, from Finder and from the media servers; inside one, as
// in "1988 - ...And Justice for All", they are the title's own.
function sanitizeSegment(input, { opens = true } = {}) {
  if (input == null) return ''
  let s = String(input)
  for (const [re, sub] of ILLEGAL_REPLACEMENTS) s = s.replace(re, sub)
  s = s.replace(/\s+/g, ' ').trim()
  s = s.replace(/[. ]+$/, '')           // trailing dots/spaces break Windows
  if (opens) s = s.replace(/^[. ]+/, '') // leading dots create hidden dirs on unix
  const upper = s.toUpperCase().replace(/\.[^.]*$/, '')
  if (RESERVED_WIN_NAMES.has(upper)) s = `_${s}`
  return s
}

// Whether a `path.relative` result leaves the folder it was measured from. The
// `..` has to be a whole segment: `...And Justice for All.mkv` starts with two
// dots and goes nowhere. Absolute is what Windows answers across drives.
function leavesRoot(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
}

// True if `child` is inside `root` (or equal to it). Both should be absolute.
function isInsideRoot(child, root) {
  return !leavesRoot(path.relative(root, child))
}

// The path from `root` to something strictly inside it, or null for anything
// else: the root itself, or a path that climbs out of it.
function relativeWithin(root, absolute) {
  const rel = path.relative(root, absolute)
  return rel && !leavesRoot(rel) ? rel : null
}

module.exports = { sanitizeSegment, isInsideRoot, relativeWithin }
