// Fuzzy matching between a folder name and a metadata candidate.
//
// Folder names in a messy library lose spaces and punctuation
// ("theemporersblades", "FreetheDarkness"), so comparison happens on a
// compacted alphanumeric-only form using character bigrams. That is robust
// to exactly the damage these folder names have suffered, where token-based
// comparison scores them at zero.

const { sanitizeSegment } = require('./paths')

function compact(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')  // strip combining accents
    .replace(/[^a-z0-9]/g, '')
}

// The same with the letters of every script in it, for whether two names are one: to
// `compact`, all of Cyrillic is nothing, and "Сталкер" is "Солярис". An accent is left
// out of a Latin or Greek letter, and what is written or not as one likes of a Hebrew,
// an Arabic or a Russian one. In any other, a mark is part of the letter.
function key(s) {
  return String(s ?? '').replace(/[™℠®©\u02b0-\u02ff]/g, '').normalize('NFKD').toLowerCase()
    .replace(/(\p{L}?)(\p{M}+)/gu, (_, letter, marks) => (/[^\p{Script=Latin}\p{Script=Greek}]/u.test(letter) ? letter + marks : letter))
    .replace(/[\u0591-\u05c7\u064b-\u0652\u0640]|(?<=е)\u0308/gu, '').replace(/[^\p{L}\p{N}\p{M}]/gu, '')
}

// Whether two names are the same but for case, accents and punctuation. Of nothing but
// punctuation, one is the other as it is written, or as a disk can hold it.
//
// One that is written twice over, as "Lantern 灯笼" is, is the one that has only the
// Latin half of it, which is as a rule all that a provider calls it.
function sameTitle(a, b) {
  const [x, y] = besideItsOwn(a, b) ? [latin(a), latin(b)] : [key(a), key(b)]
  if (x || y) return x === y
  const [on, off] = [a, b].map(name => sanitizeSegment(name))
  return on === off || !on || !off
}

// Whether a name has letters in it that `compact` drops.
const inOtherLetters = s => /(?!\p{Script=Latin})\p{L}/u.test(key(s))
const latin = s => key(s).replace(/(?!\p{Script=Latin})\p{L}\p{M}*/gu, '')
const others = s => key(s).replace(/[\p{Script=Latin}\p{N}]/gu, '')
// Whether both names have Latin letters to go by, and one has nothing in other letters
// that the other has not got as well.
const besideItsOwn = (a, b) => (inOtherLetters(a) || inOtherLetters(b)) && [a, b].every(s => /\p{L}/u.test(latin(s))) &&
  (others(a).includes(others(b)) || others(b).includes(others(a)))
// Whether what `compact` drops tells the two apart.
const lettersCount = (a, b) => (inOtherLetters(a) || inOtherLetters(b)) && !besideItsOwn(a, b)

function bigrams(s) {
  const out = new Map()
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2)
    out.set(g, (out.get(g) ?? 0) + 1)
  }
  return out
}

// Sørensen–Dice coefficient over character bigrams. 0 → nothing in common,
// 1 → identical once compacted.
//
// Of names in other letters, `compact` leaves a number at the most, and two that share
// one are not alike for that. They are never more alike than all of their letters are;
// nothing is changed for two in Latin ones.
const similarity = (a, b) => {
  const alike = dice(compact(a), compact(b))
  return alike > 0 && lettersCount(a, b) ? Math.min(alike, dice(key(a), key(b))) : alike
}

function dice(x, y) {
  if (!x || !y) return 0
  if (x === y) return 1
  if (x.length < 2 || y.length < 2) return x === y ? 1 : 0

  const bx = bigrams(x)
  const by = bigrams(y)
  let overlap = 0
  for (const [g, n] of bx) {
    const m = by.get(g)
    if (m) overlap += Math.min(n, m)
  }
  return (2 * overlap) / (x.length - 1 + y.length - 1)
}

// True when one compacted string begins the other. A folder name and the
// official title agree at the *start* ("Oathbringer" vs "Oathbringer: Book
// Three of the Stormlight Archive"), so the boost is anchored to the front.
// An unanchored substring test would reward coincidence — "Dark Tidings"
// sits inside "FreetheDarknessKingsDarkTidingsBook1" without being its title.
const MIN_PREFIX_LEN = 6

function sharesPrefix(a, b) {
  const x = compact(a)
  const y = compact(b)
  if (x.length < MIN_PREFIX_LEN || y.length < MIN_PREFIX_LEN) return false
  if (!x.startsWith(y) && !y.startsWith(x)) return false
  return !lettersCount(a, b) || key(a).startsWith(key(b)) || key(b).startsWith(key(a))
}

// Score a metadata candidate against what we know about the folder.
// Returns 0..1. Title carries most of the weight; a matching author is a
// strong corroborating signal, a mismatched one is only a mild penalty
// (folder authors are frequently wrong — that is often why we are here).
function scoreCandidate({ title, author }, candidate) {
  const full = candidate.subtitle
    ? `${candidate.title} ${candidate.subtitle}`
    : candidate.title

  let titleScore = Math.max(
    similarity(title, candidate.title),
    similarity(title, full)
  )
  if (titleScore < 1 && (sharesPrefix(title, candidate.title) || sharesPrefix(title, full))) {
    titleScore = Math.max(titleScore, 0.85)
  }

  const candAuthor = candidate.authors?.[0]
  if (!author || !candAuthor) return round(titleScore * 0.9)

  const authorScore = similarity(author, candAuthor)
  if (authorScore >= 0.7) return round(Math.min(1, titleScore * 0.8 + 0.2))
  return round(titleScore * 0.75)
}

function round(n) {
  return Math.max(0, Math.min(1, Math.round(n * 1000) / 1000))
}

// Rank candidates best-first, annotating each with its score.
function rankCandidates(query, candidates) {
  return candidates
    .map(c => ({ ...c, matchScore: scoreCandidate(query, c) }))
    .sort((a, b) => b.matchScore - a.matchScore)
}

module.exports = { similarity, dice, sharesPrefix, scoreCandidate, rankCandidates, compact, key, sameTitle, round }
