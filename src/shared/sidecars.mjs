// A film's subtitles, `.nfo`, artwork and chapter files share its name and
// differ only in what follows it:
//
//   Inception (2010).mkv
//   Inception (2010).en.srt
//   Inception (2010).nfo
//   Inception (2010)-poster.jpg
//
// They have to move and rename *with* it. A media server matched them to the
// film by name, so renaming the film alone silently orphans every one of them
// — a partial rename leaves a library worse than it found it, which is why the
// executor treats the whole set as a single operation and rolls back rather
// than leaving half of it done.
//
// Nothing here knows what a subtitle is. Which files belong to an item is the
// media type's answer, given as names; this is the rule for what they are
// called afterwards. Shared between the main process and the renderer so that
// preflight, the executor, undo and the review screen cannot disagree about
// which files a move touches or what they end up called.

export // Path handling, without `node:path`. This module is shared with the renderer,
// which is sandboxed and has no Node builtins — and the same rule has to apply
// on both sides or the review screen would promise a rename the executor does
// not perform. The separator is taken from the input rather than from the
// platform, so an absolute Windows path comes back with backslashes and a
// library-relative one comes back as it went in.
const lastSep = p => Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
const dirOf = p => (lastSep(p) < 0 ? '' : p.slice(0, lastSep(p)))
const baseOf = p => (lastSep(p) < 0 ? p : p.slice(lastSep(p) + 1))
const sepOf = p => (p.includes('\\') && !p.includes('/') ? '\\' : '/')
const joinIn = (dir, name, sep) => (dir ? `${dir}${sep}${name}` : name)

// The name without its extension. A leading dot is part of the name, not an
// extension, so ".nfo" is its own stem.
export function stemOf(name) {
  const dot = String(name ?? '').lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : String(name ?? '')
}

// Whether `name` is `stem` with something added after it, rather than a longer
// word or number that merely starts the same way: "Alien.en.srt" follows
// "Alien"; "Aliens.srt" does not, nor "Track 10.lrc" after "Track 1".
export function followsStem(name, stem) {
  return !!stem && name.startsWith(stem) && !/^[\p{L}\p{N}\p{M}]/u.test(name.slice(stem.length))
}

// What counts as a video by its name. Kept here because the rule for a film in
// parts needs it on both sides.
export const VIDEO_EXTENSION_RE = /\.(mkv|mp4|avi|m4v|mov|wmv|flv|webm|mpg|mpeg|m2ts|ts|iso|divx|vob)$/i

// Two halves of names compared as parts of one film are: case and the
// punctuation between words make no difference.
export const sameWords = s => String(s ?? '').normalize('NFC').toLowerCase().replace(/[\s._\-()[\]{}]+/g, ' ').trim()

// Which part of a film a name without its extension says it is: "cd1",
// "Disc 2", "part 1", "(1 of 2)". The last such marker counts, except that a
// "DVD5" or "DVD9" after another is the size of the disc.
//
// `base` is the name with the marker and the separators before it taken out,
// which is what a file belonging to the whole film is named for.
const PART_RE = /(?<![\p{L}\p{N}])(?:(cd|dis[ck]|dvd|part|pt)[\s._-]*(\d{1,2})|(\d{1,2})[\s._]?of[\s._]?(\d{1,2}))(?![\p{L}\p{N}])/giu

export function partOf(stem) {
  const found = [...String(stem ?? '').matchAll(PART_RE)]
  const m = found.filter(f => !/^dvd[\s._-]*[59]$/i.test(f[0])).pop() ?? found.pop()
  if (!m) return null
  const before = stem.slice(0, m.index).replace(/[\s._\-([]+$/, '')
  const after = stem.slice(m.index + m[0].length).replace(/^[)\]]/, '')
  const word = m[1]?.toLowerCase()
  return {
    n: Number(m[2] ?? m[3]),
    total: m[4] ? Number(m[4]) : null,
    word: word === 'pt' ? 'part' : (word ?? 'of'),
    before, after,
    base: before && `${before}${after}`,
  }
}

const samePartSet = (a, b) =>
  !!a && !!b && sameWords(a.before) === sameWords(b.before) && sameWords(a.after) === sameWords(b.after)

// The other parts among a primary's companions: videos only. A subtitle left
// over from a part that is not there says nothing about how to name this one.
const partsIn = (part, sidecars) => (sidecars ?? [])
  .filter(name => name && VIDEO_EXTENSION_RE.test(name))
  .map(name => ({ stem: stemOf(name), part: partOf(stemOf(name)) }))
  .filter(s => samePartSet(part, s.part))

// How a part is written once it is filed. Plex and Jellyfin both read
// "Heat (1995) - cd1" and "Heat (1995) - cd2" as one film.
const partSuffix = n => ` - cd${n}`

// What a primary's new name has to end in: its part, when another part of the
// same film travels with it, and nothing otherwise.
export function partSuffixFor(primaryName, sidecars = []) {
  const part = partOf(stemOf(primaryName))
  if (!part) return ''
  return partsIn(part, sidecars).some(other => other.part.n !== part.n) ? partSuffix(part.n) : ''
}

// The rename of anything a film in parts carries besides what follows the
// primary itself: the other parts, what follows them, and what is named for
// the film as a whole. Null when the primary is not one of several parts.
function partRenamer(fromStem, toStem, sidecars) {
  const suffix = partSuffixFor(`${fromStem}.x`, sidecars)
  if (!suffix || !toStem.endsWith(suffix)) return null
  const part = partOf(fromStem)
  const toBase = toStem.slice(0, -suffix.length)
  const stems = partsIn(part, sidecars).sort((a, b) => b.stem.length - a.stem.length)
  // What the whole film is called, as each part spells it.
  const bases = [part, ...stems.map(s => s.part)].map(p => p.base)
  return name => {
    const own = stems.find(s => followsStem(name, s.stem))
    if (own) return `${toBase}${partSuffix(own.part.n)}${name.slice(own.stem.length)}`
    const base = bases.find(b => followsStem(name, b))
    return base ? `${toBase}${name.slice(base.length)}` : null
  }
}

// Every rename one file item implies, the primary first.
//
// `sidecars` are file names — not paths — sitting in the same directory as the
// primary, each following its stem (see `followsStem`). One that does not is
// left alone rather than guessed at: renaming a file we cannot account for is
// worse than leaving it where it is. The check is repeated here because a scan
// stored by an earlier version may list a longer name that merely begins the
// same way.
//
// The exception is a film in parts, whose other parts are in `sidecars` too.
// Each keeps its own number: see `partRenamer`.
export function fileMoves({ from, to, sidecars = [] }) {
  if (!from || !to) return from ? [{ from, to }] : []

  const fromDir = dirOf(from)
  const toDir = dirOf(to)
  const fromStem = stemOf(baseOf(from))
  const toStem = stemOf(baseOf(to))

  const ofSet = partRenamer(fromStem, toStem, sidecars)
  const moves = [{ from, to }]
  for (const name of sidecars) {
    if (!name) continue
    const renamed = followsStem(name, fromStem) ? `${toStem}${name.slice(fromStem.length)}` : ofSet?.(name)
    if (!renamed) continue
    moves.push({
      from: joinIn(fromDir, name, sepOf(from)),
      to: joinIn(toDir, renamed, sepOf(to)),
    })
  }
  return moves
}

// The files that belong to one primary, out of the directory entries the
// scanner already read, so this costs no extra syscall. A companion:
//
//   - sits in the same directory, and follows the primary's stem
//   - is never itself a primary — `primaries` names every media file in the
//     directory, and is required: without it `Aliens.mkv` is a companion
//   - belongs to one owner only: the primary with the longest stem it follows,
//     and between equal stems (`Heat.mkv`, `Heat.mp4`) the alphabetically first
export function sidecarsFor(primaryName, entries, primaries) {
  if (!Array.isArray(primaries)) throw new Error('sidecarsFor needs the names of the primary files beside it')
  const stem = stemOf(primaryName)
  const isPrimary = new Set(primaries)
  const hasBetterOwner = name => primaries.some(other => {
    if (other === primaryName) return false
    const otherStem = stemOf(other)
    if (!followsStem(name, otherStem)) return false
    return otherStem.length > stem.length || (otherStem === stem && other < primaryName)
  })
  return entries
    .filter(e => e.isFile() && e.name !== primaryName && !isPrimary.has(e.name))
    .map(e => e.name)
    .filter(name => followsStem(name, stem) && !hasBetterOwner(name))
    .sort()
}
