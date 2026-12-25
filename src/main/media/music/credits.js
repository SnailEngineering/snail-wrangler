// Who a record is by, from who its tracks say they are by.

const spaced = name => ` ${String(name ?? '').normalize('NFKC').toLowerCase().replace(/^the\s+|,\s*the$/g, '').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim()} `
const joined = name => String(name ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '')
const distinct = names => {
  const seen = new Map()
  for (const name of names) if (name && !seen.has(spaced(name))) seen.set(spaced(name), name)
  return [...seen.values()]
}

// "The Examples feat. Dee Jay" is The Examples. "Little Feat" is nobody's guest.
const GUEST_RE = /\s*[([]?\s*(?<![\p{L}\p{N}])(?:feat|ft|featuring)(?![\p{L}\p{N}])\.?\s*(?!(?:feat|ft|featuring)(?![\p{L}\p{N}]))[^\s)\].].*$/iu
const withoutGuests = name => name.replace(GUEST_RE, '').trim() || name

// What stands between two names: "The Examples & Dee Jay", and not "The Examples Trio".
const ALSO_RE = /^\s*(?:[&,+/;×]|(?:and|with|x|vs)(?![\p{L}\p{N}]))/iu
const leads = (name, other) => other === name ||
  (other.toLowerCase().startsWith(name.toLowerCase()) && ALSO_RE.test(other.slice(name.length)))

// The artists there are once each one's guests are left out. One who is on every track,
// with somebody else on some of them, is the one it is by.
function mainArtists(names) {
  const all = distinct(names)
  if (all.length < 2) return all
  const main = distinct(all.map(withoutGuests))
  const [shortest] = [...main].sort((a, b) => a.length - b.length)
  return main.every(name => leads(shortest, name)) ? [shortest] : main
}

// --- a slash ----------------------------------------------------------------

// An ID3v2.3 tag lists its artists with a slash between them, so "AC/DC" reads as two.
// `slashed` is the tag as it was written. What the file says elsewhere and what its
// folders are called tell which it is, and where nothing does it is in doubt: true for
// one name, false for a list, null for neither.
function isOneName(item, others) {
  const { slashed, albumArtist } = item.tags
  const first = slashed.split('/')[0]
  if (albumArtist && joined(albumArtist) === joined(slashed)) return true
  if (albumArtist && joined(albumArtist) === joined(first)) return false
  // Initials, as "AC/DC" is.
  if (slashed.split('/').every(part => /^[\p{Lu}\d]{1,2}$/u.test(part.trim()))) return true
  const above = item.segments.slice(0, -1).map(joined)
  if (above.some(name => name.startsWith(joined(slashed)))) return true
  // On its own on another track, or beside somebody else there.
  if (others.some(tags => tags.artist === first && tags.slashed !== slashed)) return false
  return above.some(name => joined(first) && name.startsWith(joined(first))) ? false : null
}

// A file's tags with the artist as it is, and whether that is in doubt.
function withArtist(item, others) {
  if (!item.tags?.slashed) return item
  const { slashed, ...tags } = item.tags
  const one = isOneName(item, others)
  return {
    ...item,
    tags: one ? { ...tags, artist: slashed, artists: [slashed] } : tags,
    ...(one === null && !tags.albumArtist ? { artistInDoubt: slashed } : {}),
  }
}

module.exports = { mainArtists, withArtist, withoutGuests }
