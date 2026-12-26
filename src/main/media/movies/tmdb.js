const path = require('path')
const { getJson, rateLimiter } = require('../../http')
const { similarity, sharesPrefix, round } = require('../../match')
const { withoutReading } = require('../refresh')
const { render } = require('../../templates')
const { TOKENS, DEFAULT_PATTERN } = require('./layout')
const { parseMovieFolder } = require('./folder-name')
const { areApart, isUnlike, folderIdOf } = require('./ids')
const { sameTitle } = require('../../match')
const { renamesIn } = require('./versions')
const { partSuffixFor } = require('../../../shared/sidecars.mjs')

const BASE_URL = 'https://api.themoviedb.org/3'
// TMDB serves posters from its own image host, at a size chosen by path.
const IMAGE_BASE = 'https://image.tmdb.org/t/p/w342'

// TMDB asks for reasonable use rather than publishing a hard ceiling. Four a
// second is far below anything they would notice and still walks a
// five-hundred-film library in a couple of minutes.
const REQUEST_INTERVAL_MS = 250

// Minimum score for a search hit to be accepted without asking. A title *and*
// a year agreeing clears this comfortably; a title alone rarely should, since
// remakes share titles exactly — there are three films called "The Mummy".
const MIN_AUTO_MATCH_SCORE = 0.55

const throttle = rateLimiter(REQUEST_INTERVAL_MS)

// A library with no key configured is not an error to retry — it is a setting
// to fill in, which the home card already says as "not configured".
const NO_KEY = 'no TMDB API key configured'

function url(pathname, apiKey, params = {}) {
  const query = new URLSearchParams({ api_key: apiKey, ...params })
  return `${BASE_URL}${pathname}?${query}`
}

const yearOf = releaseDate => (/^(\d{4})/.exec(releaseDate ?? '') ?? [])[1] ?? null

// TMDB's shape, reduced to the fields a proposal and a card need. `directors`
// is only present on a detail fetch — a search result carries no credits.
function normalize(movie) {
  return {
    tmdbId: movie.id != null ? String(movie.id) : null,
    imdbId: movie.imdb_id || null,
    title: movie.title ?? movie.original_title ?? 'Unknown Title',
    originalTitle: movie.original_title ?? null,
    year: yearOf(movie.release_date),
    releaseDate: movie.release_date || null,
    directors: (movie.credits?.crew ?? []).filter(c => c.job === 'Director').map(c => c.name),
    coverUrl: movie.poster_path ? `${IMAGE_BASE}${movie.poster_path}` : null,
    source: 'tmdb',
  }
}

// One film by its TMDB id, with credits, so the folder can carry an IMDb id
// and the card can name a director. Both cost nothing extra: TMDB appends
// credits to the same request.
async function fetchById(id, apiKey) {
  if (!apiKey) return { error: NO_KEY }
  await throttle()
  const res = await getJson(url(`/movie/${encodeURIComponent(id)}`, apiKey, { append_to_response: 'credits' }), { throttle })
  if (res.notFound) return { notFound: true, reason: 'no such tmdb id' }
  return res
}

async function search(title, year, apiKey) {
  if (!apiKey) return { results: [], error: NO_KEY }
  await throttle()
  const params = { query: title, include_adult: 'false' }
  if (year) params.primary_release_year = year
  const res = await getJson(url('/search/movie', apiKey, params), { throttle })
  if (res.error) return { results: [], error: res.error }
  return { results: (res.data?.results ?? []).map(normalize), error: null }
}

// How well a candidate answers what the folder name said. The year does the
// work a folder author does for audiobooks: it is the thing that separates two
// films sharing a title, so agreeing on it is a strong signal and disagreeing
// by more than a year is a strong one against.
function scoreCandidate({ title, year }, candidate) {
  let titleScore = Math.max(
    similarity(title, candidate.title),
    similarity(title, candidate.originalTitle ?? '')
  )
  // A folder often keeps the short title where the provider carries the full
  // one — "Dune" against "Dune: Part One".
  if (titleScore < 1 && (sharesPrefix(title, candidate.title) || sharesPrefix(title, candidate.originalTitle ?? ''))) {
    titleScore = Math.max(titleScore, 0.85)
  }

  if (!year || !candidate.year) return round(titleScore * 0.9)

  // A festival run and a wide release land in different years for the same
  // film, so one year out is not a disagreement.
  const gap = Math.abs(Number(year) - Number(candidate.year))
  if (gap === 0) return round(Math.min(1, titleScore * 0.8 + 0.2))
  if (gap === 1) return round(Math.min(1, titleScore * 0.85 + 0.1))
  // Further out than that, an exactly-matching title is the *reason* to doubt
  // it rather than to trust it: that is what a remake looks like. The halving
  // puts a perfect title with a wrong year just under the bar, so it is
  // reported as unmatched and settled by a person. The merely mistyped year is
  // already handled — a year search that finds nothing is retried without one,
  // and lands within a year of the truth.
  return round(titleScore * 0.5)
}

function rankCandidates(query, candidates) {
  return candidates
    .map(c => ({ ...c, matchScore: scoreCandidate(query, c) }))
    .sort((a, b) => b.matchScore - a.matchScore)
}

// Search, and take the best candidate if it clears the bar. A folder with a
// year that finds nothing is searched again without it: the year in the name
// is frequently the thing that is wrong.
async function searchBestMatch(title, year, apiKey) {
  let { results, error } = await search(title, year, apiKey)
  if (error) return { match: null, score: 0, error }

  if (results.length === 0 && year) {
    ;({ results, error } = await search(title, null, apiKey))
    if (error) return { match: null, score: 0, error }
  }
  if (results.length === 0) return { match: null, score: 0, error: null }

  const best = rankCandidates({ title, year }, results)[0]
  if (best.matchScore < MIN_AUTO_MATCH_SCORE) return { match: null, score: best.matchScore, error: null }

  const { matchScore, ...metadata } = best
  return { match: metadata, score: matchScore, error: null }
}

// A search hit carries no IMDb id and no credits, and the folder wants both.
// Filling them in is one more request against an id that is now known, and it
// is cached under that id for every later scan.
async function withDetail(match, cache, apiKey) {
  if (!match?.tmdbId) return match
  const cached = cache?.getById(match.tmdbId)
  if (cached?.metadata) return cached.metadata

  const res = await fetchById(match.tmdbId, apiKey)
  if (!res.data) return match
  const full = normalize(res.data)
  cache?.setById(full.tmdbId, { metadata: full })
  return full
}

// Returns { metadata, error, fromCache, matchScore }. `metadata` is null when
// nothing matched; `error` is set only on a network or configuration failure.
//
// A film found for a name with a cut in its title says whether the whole of that was
// asked about: `wholeTried`, or `wholeUnasked` where it could not be.
async function fetchMetadata(item, cache = null, options = {}) {
  const { unasked, ...found } = await findFilm(item, cache, options)
  if (!found.metadata || !parseMovieFolder(item.folderName).whole) return found
  return { ...found, metadata: { ...found.metadata, ...(unasked ? { wholeUnasked: true } : { wholeTried: true }) } }
}

async function findFilm(item, cache, { tmdbApiKey } = {}) {
  if (!tmdbApiKey) return { metadata: null, error: NO_KEY, fromCache: false, matchScore: 0 }

  // An id written into the folder name is definitive — no search can beat it.
  if (item.tmdbId) {
    const cached = cache?.getById(item.tmdbId)
    if (cached?.metadata) {
      return { metadata: cached.metadata, error: null, fromCache: true, matchScore: 1, stale: !!cached.stale }
    }
    if (!cached?.notFound) {
      const res = await fetchById(item.tmdbId, tmdbApiKey)
      if (res.data) {
        const meta = normalize(res.data)
        cache?.setById(meta.tmdbId, { metadata: meta })
        return { metadata: meta, error: null, fromCache: false, matchScore: 1 }
      }
      if (res.notFound) cache?.setById(item.tmdbId, { metadata: null, notFound: true, reason: res.reason })
      else if (res.error) return { metadata: null, error: res.error, fromCache: false, matchScore: 0 }
    }
    // fall through: the id in the name may simply be wrong
  }

  const { title, year, whole } = parseMovieFolder(item.folderName)
  if (!title) return { metadata: null, error: null, fromCache: false, matchScore: 0 }

  // "Extended Stay" may be what a film is called, and is asked for first.
  const asWhole = whole ? await wholeTitle(whole, year, cache, tmdbApiKey) : null
  if (asWhole?.metadata) return asWhole

  const found = { ...await byTitle(title, year, cache, tmdbApiKey), unasked: !!asWhole?.error }
  if (!found.metadata || !areApart(item, found.metadata)) return found
  // The id in the folder says that it is another film, and which.
  // Where that cannot be asked, the next scan does: see `stillHolds`.
  const own = item.imdbId ? await byImdbId(item.imdbId, cache, tmdbApiKey) : null
  return own?.metadata ? own : found
}

// The film called just this, word for "extended" word, or none.
async function wholeTitle(title, year, cache, apiKey) {
  const key = `${title}|whole`
  const cached = cache?.getBySearch(key, year)
  if (cached) return { metadata: cached.metadata ?? null, error: null, fromCache: true, matchScore: cached.matchScore ?? 0, stale: !!cached.metadata && !!cached.stale, ...(cached.stale ? { refresh: [{ title, year, whole: true }] } : {}) }

  const { results, error } = await search(title, year, apiKey)
  if (error) return { metadata: null, error, fromCache: false, matchScore: 0 }
  const [best] = rankCandidates({ title, year }, results.filter(c => [c.title, c.originalTitle].some(name => name && sameTitle(name, title))))
  if (!best || best.matchScore < MIN_AUTO_MATCH_SCORE) {
    cache?.setBySearch(key, year, { metadata: null, notFound: true, matchScore: best?.matchScore ?? 0 })
    return { metadata: null, error: null, fromCache: false, matchScore: 0 }
  }
  const { matchScore, ...match } = best
  const metadata = await withDetail(match, cache, apiKey)
  cache?.setBySearch(key, year, { metadata, matchScore })
  return { metadata, error: null, fromCache: false, matchScore }
}

// The film with this IMDb id, cached under it.
async function byImdbId(imdbId, cache, apiKey) {
  const cached = cache?.getById(imdbId)
  if (cached) return { metadata: cached.metadata ?? null, error: null, fromCache: true, matchScore: 1, stale: !!cached.metadata && !!cached.stale, ...(cached.stale ? { refresh: [{ imdbId }] } : {}) }

  await throttle()
  const res = await getJson(url(`/find/${encodeURIComponent(imdbId)}`, apiKey, { external_source: 'imdb_id' }), { throttle })
  if (!res.data && !res.notFound) return { metadata: null, error: res.error ?? 'no answer', fromCache: false, matchScore: 0 }
  const [film] = res.data?.movie_results ?? []
  if (!film) {
    cache?.setById(imdbId, { metadata: null, notFound: true, reason: 'no such imdb id' })
    return { metadata: null, error: null, fromCache: false, matchScore: 0 }
  }
  const full = await withDetail({ ...normalize(film), imdbId }, cache, apiKey)
  cache?.setById(imdbId, { metadata: full })
  return { metadata: full, error: null, fromCache: false, matchScore: 1 }
}

async function byTitle(title, year, cache, tmdbApiKey) {
  const cached = cache?.getBySearch(title, year)
  if (cached?.metadata) {
    return { metadata: cached.metadata, error: null, fromCache: true, matchScore: cached.matchScore ?? 0, stale: !!cached.stale, ...(cached.stale ? { refresh: [{ title, year }] } : {}) }
  }
  if (cached?.notFound) {
    return { metadata: null, error: null, fromCache: true, matchScore: cached.matchScore ?? 0 }
  }

  const { match, score, error } = await searchBestMatch(title, year, tmdbApiKey)
  if (error) return { metadata: null, error, fromCache: false, matchScore: 0 }

  if (match) {
    const full = await withDetail(match, cache, tmdbApiKey)
    cache?.setBySearch(title, year, { metadata: full, matchScore: score })
    return { metadata: full, error: null, fromCache: false, matchScore: score }
  }

  cache?.setBySearch(title, year, { metadata: null, notFound: true, matchScore: score })
  return { metadata: null, error: null, fromCache: false, matchScore: score }
}

// Ask again for what was found by a title, or by an IMDb id, and keep the answer where that
// was found. Not a film whose record could not be had: what is there has more in it.
async function refresh({ title, year, whole, imdbId }, cache, { tmdbApiKey } = {}) {
  if (!tmdbApiKey) return false
  const asked = new Set()
  const to = withoutReading(cache, { takes: ({ metadata }) => !metadata || asked.has(metadata.tmdbId) })
  const fresh = {
    ...to,
    setById(id, entry) {
      if (id === imdbId && entry.metadata && !asked.has(entry.metadata.tmdbId)) return
      if (id !== imdbId) asked.add(id)
      to.setById(id, entry)
    },
  }
  const { error } = imdbId ? await byImdbId(imdbId, fresh, tmdbApiKey)
    : await (whole ? wholeTitle : byTitle)(title, year, fresh, tmdbApiKey)
  return !error
}

// --- the edit drawer ------------------------------------------------------

async function searchTitleMulti(title, year, { tmdbApiKey } = {}) {
  const { results, error } = await search(title, year || null, tmdbApiKey)
  if (error) return { results: [], error }
  return { results: rankCandidates({ title, year }, results), error: null }
}

async function fetchOneById(id, { tmdbApiKey } = {}) {
  const res = await fetchById(id, tmdbApiKey)
  if (res.data) return { metadata: normalize(res.data), error: null }
  if (res.notFound) return { metadata: null, error: null }
  return { metadata: null, error: res.error ?? 'unknown error' }
}

// --- the proposal ---------------------------------------------------------

// What one film is worth to each token of a layout pattern. The only place the
// engine's vocabulary and TMDB's meet.
function layoutValues(metadata, { keepTitle, edition } = {}) {
  return {
    title: keepTitle || metadata.title,
    year: metadata.year ?? null,
    // The edition is the folder's, not the provider's: TMDB has one record for
    // a film and the library may hold two cuts of it. It reaches here either
    // from the folder being proposed for, or from a hand edit, which is why
    // the merged record carries one too.
    edition: edition ?? metadata.edition ?? null,
    // The folder's own, where it was matched to another film: see ids.js.
    imdbId: folderIdOf(metadata) ? metadata.folderImdbId ?? null : metadata.imdbId ?? null,
    tmdbId: folderIdOf(metadata) ? metadata.folderTmdbId ?? null : metadata.tmdbId ?? null,
  }
}

// Confidence in the *identification*, not in the desirability of the move. An
// id round-trip is as certain as this gets; a search is only as good as its
// score.
function scoreConfidence(item, metadata, matchScore) {
  // By an id that says another film than the title and the year do.
  if (item.year && isUnlike(item, metadata)) return 0.4
  if (item.tmdbId && item.tmdbId === metadata.tmdbId) return 1
  if (item.imdbId && item.imdbId === metadata.imdbId) return 1
  // It may be the name of another film.
  if (metadata.wholeUnasked) return Math.min(0.6, matchScore > 0 ? matchScore : 0.4)
  if (typeof matchScore === 'number' && matchScore > 0) return Math.max(0, Math.min(0.95, matchScore))
  return item.year && item.year === metadata.year ? 0.6 : 0.4
}

function buildProposal(item, metadata, libraryRoot, options = {}) {
  const pattern = options.pattern || DEFAULT_PATTERN
  const values = layoutValues(metadata, options)
  const placed = edition => render(pattern, { ...values, edition }, { tokens: TOKENS })
  const { films } = item
  // Every cut of a film in one folder, which is then named for none of them.
  const shared = item.together || films?.together || films?.versions.length > 1
  const segments = placed(shared ? null : values.edition)

  // A film sitting loose is filed into a folder of its own and renamed to
  // match it, which is the shape a media server reads. Its extension is kept
  // exactly — preflight refuses a move that would change one, since renaming
  // .mkv to .mp4 transcodes nothing. One of several parts says which it is.
  if (item.kind === 'file' && segments.length > 0) {
    const part = partSuffixFor(item.folderName, item.sidecars)
    segments.push(`${placed(values.edition).at(-1)}${part}${path.extname(item.folderName ?? '')}`)
  }

  // The names of the files in its folder, for a library that has them follow it.
  const fileNames = films && item.kind !== 'file'
    ? renamesIn(films, edition => placed(films.versions.length > 1 ? edition : values.edition).at(-1))
    : []

  const proposedPath = [libraryRoot, ...segments].join(path.sep)
  return {
    ...item,
    metadata,
    proposedPath,
    fileNames,
    confidence: scoreConfidence(item, metadata, options.matchScore),
    changed: proposedPath !== item.path || fileNames.length > 0,
  }
}

module.exports = {
  fetchMetadata, refresh, buildProposal, layoutValues, normalize, search, fetchById,
  searchBestMatch, searchTitleMulti, fetchOneById, scoreCandidate, rankCandidates,
  MIN_AUTO_MATCH_SCORE, IMAGE_BASE, NO_KEY,
}
