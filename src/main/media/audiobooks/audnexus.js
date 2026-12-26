const path = require('path')
const { render } = require('../../templates')
const { TOKENS, DEFAULT_PATTERN } = require('./layout')
const { getJson, rateLimiter } = require('../../http')
const audible = require('./audible')
const { rankCandidates } = require('../../match')
const { withoutReading } = require('../refresh')
const { cleanAuthorNames } = require('./names')
const { sameAsin, keepingAsin } = require('./asin')
const { shortTitle, acceptableTitles, isTitled, placeOf } = require('./title')

const BASE_URL = 'https://api.audnex.us'

// Minimum fuzzy score for a title-search hit to be accepted automatically.
// Calibrated against the messy-export patterns: genuine matches for
// run-together folder names land at 0.55–1.0, while plausible-but-wrong
// first hits land near 0.40. Anything below this is reported as "no match"
// so the user resolves it in the edit drawer rather than being handed a
// confident-looking wrong answer.
const MIN_AUTO_MATCH_SCORE = 0.5

// The most that is said of a match whose title is not the folder's. Never safe.
const UNSURE = 0.85

const throttle = rateLimiter(1000)

// Audnexus answers 404 for both "no such book" and "this ASIN is not sold in
// the configured region" — the latter is common and actionable, so the reason
// is carried through instead of being flattened into a bare miss.
function notFoundReason(body) {
  const code = body?.error?.code
  if (code === 'REGION_UNAVAILABLE') return 'region_unavailable'
  return code ? String(code).toLowerCase() : null
}

async function fetchByAsin(asin, region = 'us') {
  await throttle()
  const params = region && region !== 'us' ? `?region=${encodeURIComponent(region)}` : ''
  const res = await getJson(`${BASE_URL}/books/${encodeURIComponent(asin)}${params}`, { throttle })
  // Audnexus says so in JSON. A 404 that is a web page, or nothing, is from something
  // in front of it, and says nothing about the book.
  if (res.notFound && !res.body) return { error: 'HTTP 404 with no answer in it' }
  if (res.notFound) return { notFound: true, reason: notFoundReason(res.body) }
  return res
}

function normalize(book) {
  return {
    asin: book.asin ?? null,
    title: book.title ?? 'Unknown Title',
    subtitle: book.subtitle ?? null,
    authors: cleanAuthorNames((book.authors ?? []).map(a => a.name)),
    narrators: (book.narrators ?? []).map(n => n.name).filter(Boolean),
    seriesName: book.seriesPrimary?.name ?? null,
    seriesPosition: book.seriesPrimary?.position != null ? String(book.seriesPrimary.position) : null,
    coverUrl: book.image ?? null,
    source: 'audnexus',
  }
}

// Turn a folder name into a search query. Folder names arrive damaged in
// several documented ways — CamelCase run-together exports, `_ep#` suffixes,
// embedded ASINs, series-number prefixes — and Audible's search tolerates
// leftover noise better than it tolerates missing word boundaries.
function cleanTitle(name) {
  return String(name ?? '')
    .replace(/_ep\d+$/i, '')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/^\d+(\.\d+)?(-\d+(\.\d+)?(?=\s*-))?\s*-\s*/, '')
    .replace(/[_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-zA-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
}

// Search Audible and return the best-scoring candidate, or null when nothing
// clears MIN_AUTO_MATCH_SCORE. Returns the score alongside so confidence
// reflects the real strength of the match. A result with the ASIN the folder has is
// the book itself, however well another edition matches; `own` says which that is.
async function searchBestMatch(title, author, region, asin = null) {
  const { results, error } = await audible.searchBooks(title, { author, region })
  if (error) return { match: null, score: 0, error }
  if (results.length === 0) return { match: null, score: 0, error: null }

  const own = (asin && results.find(result => sameAsin(result.asin, asin))) || null
  const ranked = rankCandidates({ title, author }, results)
  const best = ranked[0]
  if (best.matchScore < MIN_AUTO_MATCH_SCORE) return { match: null, score: best.matchScore, error: null, own }

  const { matchScore, ...metadata } = best
  return { match: metadata, score: matchScore, error: null, own }
}

// What the cache knows about an ASIN, and what it learns.
//
// A search answers for one Audible store, and so does "no such book": the US
// store having nothing says nothing about the UK one. A book that was found is
// the same book wherever it was found, so hits by ASIN are shared.
//
// The US store has no scope of its own. It is the default, and it is what the
// entries written before any of this are read as.
const scopeOf = region => (region && region !== 'us' ? region : null)

function cachedByAsin(cache, asin, region) {
  const shared = cache?.getById(asin)
  if (shared?.metadata && !shared.stale) return shared
  const scope = scopeOf(region)
  const own = scope ? cache?.getById(asin, scope) : shared
  if (own?.notFound) return own
  return shared?.metadata ? shared : null
}

function rememberMiss(cache, asin, region, reason) {
  cache?.setById(asin, { metadata: null, notFound: true, reason }, scopeOf(region))
}

// Returns { metadata, error, fromCache, matchScore, notFoundReason }.
// metadata is null when nothing matched; error is set only on network/HTTP
// failure. `cache` is optional; when provided it both reads (skipping network
// calls) and writes (storing hits and confirmed-not-found results).
//
// The cache holds records as they came. That one is not of the folder's own ASIN is
// said of the folder.
async function fetchMetadata(folder, cache = null, options = {}) {
  const found = await lookUp(folder, cache, options)
  const metadata = keepingAsin(folder, found.metadata)
  // What went stale is the record that was found, and not the one the folder names.
  const other = metadata?.folderAsin && found.stale && !found.refresh && metadata.asin
  return { ...found, metadata, ...(other ? { refresh: [metadata.asin] } : {}) }
}

async function lookUp(folder, cache, { region = 'us' } = {}) {
  if (folder.asin) {
    const cached = cachedByAsin(cache, folder.asin, region)
    if (cached?.metadata) {
      // A stale hit is served straight away; the caller refreshes it behind
      // the scenes so the next scan is current.
      return { metadata: cached.metadata, error: null, fromCache: true, matchScore: 1, stale: !!cached.stale }
    }
    if (!cached?.notFound) {
      const res = await fetchByAsin(folder.asin, region)
      if (res.data) {
        const meta = normalize(res.data)
        cache?.setById(folder.asin, { metadata: meta })
        return { metadata: meta, error: null, fromCache: false, matchScore: 1 }
      }
      if (res.notFound) {
        // A region miss is a property of the configured region, not of the
        // book, so it is not cached as a permanent negative.
        if (res.reason !== 'region_unavailable') {
          rememberMiss(cache, folder.asin, region, res.reason)
        }
      } else if (res.error) {
        return { metadata: null, error: res.error, fromCache: false, matchScore: 0 }
      }
    }
    // fall through to title search — the ASIN may be stale or region-locked
  }

  return byTitle(cleanTitle(folder.folderName), folder.segments.length > 1 ? folder.segments[0] : null, folder.asin, cache, region)
}

async function byTitle(title, author, asin, cache, region) {
  const scope = scopeOf(region)
  const cached = cache?.getBySearch(title, author, scope)
  if (cached?.metadata) {
    return {
      metadata: cached.metadata, error: null, fromCache: true,
      matchScore: cached.matchScore ?? 0, stale: !!cached.stale,
      ...(cached.stale ? { refresh: [{ title, author }] } : {}),
    }
  }
  if (cached?.notFound) {
    return { metadata: null, error: null, fromCache: true, matchScore: cached.matchScore ?? 0 }
  }

  const { match, score, error, own } = await searchBestMatch(title, author, region, asin)
  if (error) return { metadata: null, error, fromCache: false, matchScore: 0 }

  if (match) {
    cache?.setBySearch(title, author, { metadata: match, matchScore: score }, scope)
    if (match.asin) cache?.setById(match.asin, { metadata: match })
  } else {
    cache?.setBySearch(title, author, { metadata: null, notFound: true, matchScore: score }, scope)
  }

  if (own) {
    cache?.setById(asin, { metadata: own })
    return { metadata: own, error: null, fromCache: false, matchScore: 1 }
  }
  return { metadata: match, error: null, fromCache: false, matchScore: score }
}

// Ask again for what was found by a title, and keep the answer where that was found. Where
// there is none, the old one stays.
async function refreshTitle({ title, author }, cache, region) {
  const { error } = await byTitle(title, author, null, withoutReading(cache), region)
  return !error
}

// A series position fit to be put in a folder name: "2", "2.5", or "1-3" for a set of
// three, which is not the first. Returns null for anything that is not a number, so a bad value falls back to an unnumbered folder
// rather than producing one literally named "NaN - Title". The padding is the
// template's business, not this function's — a pattern that asks for two
// digits gets them, and one that doesn't, doesn't.
function positionValue(seriesPosition) {
  return placeOf(seriesPosition)
}

// What one book is worth to each token of a layout pattern. This is the only
// place the engine's vocabulary and Audible's meet: the engine knows there is
// a token called `position`, and this knows a position is a number Audnexus
// gives for a book's place in its series.
function layoutValues(metadata, { keepTitle, keepAuthor } = {}) {
  return {
    author: keepAuthor ?? metadata.authors?.[0] ?? null,
    series: metadata.seriesName ?? null,
    position: positionValue(metadata.seriesPosition),
    title: keepTitle || shortTitle(metadata),
    asin: metadata.folderAsin ?? metadata.asin ?? null,
  }
}

function buildProposal(folder, metadata, libraryRoot, options = {}) {
  // A library laid out its own way says so; the rest get the type's default.
  const pattern = options.pattern || DEFAULT_PATTERN
  const segments = render(pattern, layoutValues(metadata, options), { tokens: TOKENS })

  const proposedPath = [libraryRoot, ...segments].join(path.sep)
  const confidence = scoreConfidence(folder, metadata, options.matchScore)

  return {
    ...folder,
    metadata,
    proposedPath,
    confidence,
    changed: proposedPath !== folder.path,
  }
}

// Confidence in the *identification*, not in the desirability of the move.
// An exact ASIN round-trip is as certain as this app gets; a title search is
// only ever as good as its fuzzy score.
function scoreConfidence(folder, metadata, matchScore) {
  if (folder.asin && sameAsin(folder.asin, metadata.asin)) return 1

  if (typeof matchScore === 'number' && matchScore > 0) {
    const lastName = metadata.authors?.[0]?.split(' ').pop() ?? ''
    const authorBonus = lastName && folder.relativePath.includes(lastName) ? 0.05 : 0
    // Much the same letters are not the same book: "Book 1" and "Book 2" differ by one.
    const most = isTitled(cleanTitle(folder.folderName), metadata) ? 0.95 : UNSURE
    return Math.max(0, Math.min(most, matchScore + authorBonus))
  }

  let score = 0.5
  if (!folder.asin) score -= 0.1
  const lastName = metadata.authors?.[0]?.split(' ').pop() ?? ''
  if (lastName && folder.relativePath.includes(lastName)) score += 0.1
  return Math.max(0, Math.min(1, score))
}

// Edit-drawer helpers: a ranked candidate list for the match picker, and a
// single normalized ASIN lookup for when the user pastes an ASIN directly.
async function searchTitleMulti(title, author, { region = 'us' } = {}) {
  const { results, error } = await audible.searchBooks(title, { author, region })
  if (error) return { results: [], error }
  return { results: rankCandidates({ title, author }, results), error: null }
}

async function fetchOneByAsin(asin, { region = 'us' } = {}) {
  const res = await fetchByAsin(asin, region)
  if (res.data) return { metadata: normalize(res.data), error: null }
  if (res.notFound) {
    return {
      metadata: null,
      error: res.reason === 'region_unavailable'
        ? 'not available in the configured Audible region'
        : null,
    }
  }
  return { metadata: null, error: res.error ?? 'unknown error' }
}

module.exports = {
  fetchMetadata, refreshTitle, buildProposal, fetchByAsin, normalize, cleanTitle,
  searchTitleMulti, fetchOneByAsin, searchBestMatch, positionValue,
  shortTitle, acceptableTitles, layoutValues, rememberMiss,
  MIN_AUTO_MATCH_SCORE,
}
