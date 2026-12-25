const path = require('path')
const { getJson, rateLimiter } = require('../../http')
const { similarity, sharesPrefix, round } = require('../../match')
const { render, parse, TemplateError } = require('../../templates')
const { TOKENS, DEFAULT_PATTERN } = require('./layout')
const { parseEpisodeName } = require('./episode')
const { fromAbsolute, episodesBefore, placeNumber } = require('./number')

const BASE_URL = 'https://api.themoviedb.org/3'
const IMAGE_BASE = 'https://image.tmdb.org/t/p/w342'
const REQUEST_INTERVAL_MS = 250

// A show's name is a much stronger signal than a film's: there is usually one
// series called "Severance", where there are three films called "The Mummy".
const MIN_AUTO_MATCH_SCORE = 0.6

const throttle = rateLimiter(REQUEST_INTERVAL_MS)

const NO_KEY = 'no TMDB API key configured'

function url(pathname, apiKey, params = {}) {
  const query = new URLSearchParams({ api_key: apiKey, ...params })
  return `${BASE_URL}${pathname}?${query}`
}

const yearOf = date => (/^(\d{4})/.exec(date ?? '') ?? [])[1] ?? null

// --- the show -------------------------------------------------------------

function normalizeShow(show) {
  return {
    showId: show.id != null ? String(show.id) : null,
    showName: show.name ?? show.original_name ?? 'Unknown Show',
    originalName: show.original_name ?? null,
    showYear: yearOf(show.first_air_date),
    coverUrl: show.poster_path ? `${IMAGE_BASE}${show.poster_path}` : null,
    // Which seasons exist and how long each is, which is what absolute
    // numbering has to be counted through.
    seasons: (show.seasons ?? [])
      .map(s => ({ season: s.season_number, episodeCount: s.episode_count ?? 0 }))
      .sort((a, b) => a.season - b.season),
  }
}

function scoreShow(query, candidate) {
  let score = Math.max(
    similarity(query, candidate.showName),
    similarity(query, candidate.originalName ?? '')
  )
  // A folder often carries the short name where the provider has the full one
  // — "Star Trek Strange New Worlds" against "Star Trek: Strange New Worlds".
  if (score < 1 && (sharesPrefix(query, candidate.showName) || sharesPrefix(query, candidate.originalName ?? ''))) {
    score = Math.max(score, 0.85)
  }
  return round(score)
}

// What could not be fetched, by the cache a scan was given, which is that scan's own:
// each is asked for once in it, and again in the next.
const failures = new WeakMap()
const failedOnce = (cache, key) => cache && failures.get(cache)?.get(key)
function rememberFailure(cache, key, error) {
  if (cache) failures.set(cache, (failures.get(cache) ?? new Map()).set(key, error))
  return error
}

// A show kept without its seasons, by a version that took a failed request for an
// answer. One that has none says so.
const lacksSeasons = show => !show.seasons?.length && !show.seasonless

// The show a folder names, resolved once and cached under that name: a library
// with two hundred episodes of one series must not ask two hundred times. One kept
// without its seasons does for an episode whose own name says where it goes.
async function findShow(name, apiKey, cache, needsSeasons) {
  if (!name) return { show: null, score: 0, error: null }

  const cached = cache?.getBySearch(name, null)
  const failed = failedOnce(cache, `show:${name}`)
  if (cached?.metadata) {
    const had = { show: cached.metadata, score: cached.matchScore ?? 1, error: null, fromCache: true, stale: !!cached.stale }
    if (!needsSeasons || !lacksSeasons(cached.metadata) || !apiKey) return had
    // It may still do. Where it does not, `unasked` is why.
    if (failed) return { ...had, unasked: failed }
    const { show, error } = await fetchShow(cached.metadata.showId, apiKey)
    if (!show) return { ...had, unasked: rememberFailure(cache, `show:${name}`, error) }
    cache.setBySearch(name, null, { metadata: show, matchScore: had.score })
    return { ...had, show, fromCache: false, stale: false }
  }
  if (cached?.notFound) return { show: null, score: cached.matchScore ?? 0, error: null, fromCache: true }

  if (!apiKey) return { show: null, score: 0, error: NO_KEY }
  if (failed) return { show: null, score: 0, error: failed }
  await throttle()
  const res = await getJson(url('/search/tv', apiKey, { query: name, include_adult: 'false' }), { throttle })
  if (res.error) return { show: null, score: 0, error: rememberFailure(cache, `show:${name}`, res.error) }

  const candidates = (res.data?.results ?? []).map(normalizeShow)
  const ranked = candidates
    .map(c => ({ ...c, matchScore: scoreShow(name, c) }))
    .sort((a, b) => b.matchScore - a.matchScore)
  const best = ranked[0]

  if (!best || best.matchScore < MIN_AUTO_MATCH_SCORE) {
    cache?.setBySearch(name, null, { metadata: null, notFound: true, matchScore: best?.matchScore ?? 0 })
    return { show: null, score: best?.matchScore ?? 0, error: null }
  }

  // The search result carries no season list, and absolute numbering cannot be
  // resolved without one. One more request against an id now known; without its
  // answer there is none, and nothing to keep.
  const { matchScore, showId } = best
  const { show, error } = await fetchShow(showId, apiKey)
  if (!show) return { show: null, score: 0, error: rememberFailure(cache, `show:${name}`, error) }
  cache?.setBySearch(name, null, { metadata: show, matchScore })
  return { show, score: matchScore, error: null }
}

async function fetchShow(showId, apiKey) {
  if (!apiKey || !showId) return { show: null, error: apiKey ? 'no show to ask for' : NO_KEY }
  await throttle()
  const res = await getJson(url(`/tv/${encodeURIComponent(showId)}`, apiKey), { throttle })
  if (!res.data) return { show: null, error: res.error ?? 'TMDB has no such show', notFound: !!res.notFound }
  const show = normalizeShow(res.data)
  return { show: show.seasons.length > 0 ? show : { ...show, seasonless: true }, error: null }
}

// --- the season -----------------------------------------------------------

const seasonKey = (showId, season) => `${showId}:s${season}`

function normalizeEpisodes(data) {
  return (data?.episodes ?? []).map(e => ({
    episode: e.episode_number,
    title: e.name ?? '',
    airDate: e.air_date || null,
  }))
}

// One season's episode list, cached under the show and season it belongs to.
// Every episode of that season is then named without another request. `episodes` is
// null where there is no such season, and `error` says that nobody could tell.
//
// A season that is still running is kept with the episodes it had that day. `lacks` says
// whether a list is without what is looked for, and one that is over a day old is then
// asked for again. `unasked` is why that could not be done.
const A_DAY = 24 * 60 * 60 * 1000
const has = (episodes, n) => episodes.some(e => e.episode === n)

async function seasonEpisodes(showId, season, apiKey, cache, lacks = () => false) {
  if (showId == null || season == null) return { episodes: null, error: null }

  const key = seasonKey(showId, season)
  const cached = cache?.getById(key)
  const failed = failedOnce(cache, key)
  const had = cached?.metadata && { episodes: cached.metadata.episodes ?? [], error: null }
  if (had && !(apiKey && lacks(had.episodes) && Date.now() - Date.parse(cached.fetchedAt) > A_DAY)) return had
  if (had && failed) return { ...had, unasked: failed }
  if (cached?.notFound) return { episodes: null, error: null }

  if (!apiKey) return { episodes: null, error: NO_KEY }
  if (failed) return { episodes: null, error: failed }
  await throttle()
  const res = await getJson(url(`/tv/${encodeURIComponent(showId)}/season/${season}`, apiKey), { throttle })
  if (had && !res.data) return { ...had, unasked: rememberFailure(cache, key, res.error ?? 'TMDB no longer has the season') }
  if (res.notFound) {
    cache?.setById(key, { metadata: null, notFound: true, reason: 'no such season' })
    return { episodes: null, error: null }
  }
  if (!res.data) {
    return { episodes: null, error: rememberFailure(cache, key, res.error ?? 'no answer') }
  }

  const episodes = normalizeEpisodes(res.data)
  cache?.setById(key, { metadata: { episodes } })
  return { episodes, error: null }
}

// --- placing one file -----------------------------------------------------

// A daily show is numbered by the date it went out. Every season is searched,
// newest first, since a date-numbered show is usually being added to.
async function fromDate(show, date, apiKey, cache) {
  const seasons = [...(show?.seasons ?? [])].filter(s => s.season > 0).reverse()
  let failed = null
  for (const s of seasons) {
    // One that went out after the last that is known.
    const { episodes, error, unasked } = await seasonEpisodes(show.showId, s.season, apiKey, cache,
      s === seasons[0] ? known => !known.some(e => e.airDate >= date) : undefined)
    failed ??= error ?? unasked
    const found = (episodes ?? []).find(e => e.airDate === date)
    if (found) return { season: s.season, episode: found.episode }
  }
  return failed ? { error: failed } : null
}

// Which episode a file is, from whatever its name managed to say. Returns null
// rather than a guess: an episode filed as the wrong one is worse than an
// episode left alone, and is what the "no match" state is for. Or `{ error }`, where a
// season that would have settled it could not be fetched.
async function placeEpisode(item, show, apiKey, cache) {
  if (item.season != null && item.episodes?.length > 0) {
    return { season: item.season, episode: item.episodes[0] }
  }
  if (item.absolute != null) {
    if (item.season == null) return placeNumber(item, show, null)
    const before = episodesBefore(show, item.season)
    const { episodes, error, unasked } = await seasonEpisodes(show.showId, item.season, apiKey, cache,
      known => !has(known, item.absolute) && !(before != null && has(known, item.absolute - before)))
    if (error) return { error }
    return placeNumber(item, show, episodes) ?? (unasked ? { error: unasked } : null)
  }
  if (item.date) return fromDate(show, item.date, apiKey, cache)
  return null
}

const pad2 = n => String(n).padStart(2, '0')

// A file holding two episodes is named for both: "S01E01-E02". Naming it for
// one would lose the other, which is why these are never bulk-approved.
function episodeRange(metadata, pad = 2) {
  const numbers = metadata.episodes?.length > 1 ? metadata.episodes : [metadata.episode]
  const at = n => String(n).padStart(pad, '0')
  return numbers.map((n, i) => (i === 0 ? `E${at(n)}` : `-E${at(n)}`)).join('')
}

// How a file is referred to in one token — "S01E03", or "S01E01-E02" for one
// holding two. The review card shows it beside the title, where a season and an
// episode as separate fields would read as two numbers.
const slugFor = (season, episode, episodes) =>
  (season == null || episode == null ? '' : `S${pad2(season)}${episodeRange({ episode, episodes })}`)

function normalize(show, placed, episode, item) {
  const episodes = item.episodes?.length > 1 ? item.episodes : [placed.episode]
  return {
    episodeId: `${show.showId}-s${placed.season}e${placed.episode}`,
    slug: slugFor(placed.season, placed.episode, episodes),
    showId: show.showId,
    showName: show.showName,
    originalName: show.originalName ?? null,
    showYear: show.showYear,
    season: placed.season,
    episode: placed.episode,
    // Every episode this one file holds, so a two-parter can name both.
    episodes,
    title: episode?.title ?? '',
    airDate: episode?.airDate ?? null,
    coverUrl: show.coverUrl ?? null,
    source: 'tmdb-tv',
    // Placed by a number alone, with its folder looked at. See `stillHolds`.
    ...(item.absolute != null ? { numberChecked: true } : {}),
    // Every episode it holds is in the season, and not the first alone.
    ...(episodes.length > 1 ? { allChecked: true } : {}),
    ...(placed.unsure ? { unsure: true } : {}),
  }
}

// Returns { metadata, error, fromCache, matchScore }.
async function fetchMetadata(item, cache = null, { tmdbApiKey } = {}) {
  // The show comes from the folder rather than the file: a scene release
  // abbreviates the name ("Star.Trek.SNW") where the folder spells it out.
  const name = item.show || item.showFromName
  if (!name) return { metadata: null, error: null, fromCache: false, matchScore: 0 }

  const { show, score, error, fromCache, stale: showStale, unasked } = await findShow(name, tmdbApiKey, cache, !(item.season != null && item.episodes?.length > 0))
  if (error) return { metadata: null, error, fromCache: false, matchScore: 0 }
  if (!show) return { metadata: null, error: null, fromCache: !!fromCache, matchScore: score }

  const placed = await placeEpisode(item, show, tmdbApiKey, cache)
  if (!placed && unasked) return { metadata: null, error: unasked, fromCache: false, matchScore: 0 }
  if (!placed) return { metadata: null, error: null, fromCache: !!fromCache, matchScore: score }

  if (placed.error) return { metadata: null, error: placed.error, fromCache: false, matchScore: 0 }

  const wanted = [placed.episode, ...(item.episodes ?? [])]
  const { episodes, error: failed, unasked: later } = await seasonEpisodes(show.showId, placed.season, tmdbApiKey, cache,
    known => !wanted.every(n => has(known, n)))
  if (failed) return { metadata: null, error: failed, fromCache: false, matchScore: 0 }
  const episode = (episodes ?? []).find(e => e.episode === placed.episode)

  // The season resolved but this episode is not in it — a file numbered past
  // the end of its season. Reported rather than filed under a title it does
  // not have.
  // Nor may any other number that it has be past the end.
  if (episodes && !wanted.every(n => has(episodes, n))) {
    if (later) return { metadata: null, error: later, fromCache: false, matchScore: 0 }
    return { metadata: null, error: null, fromCache: !!fromCache, matchScore: score }
  }

  // What was served past its age, named the way `refreshById` takes it: the
  // show under the folder name that found it, and the season under its show.
  // The episode's own id is neither, which is why `externalIdOf` will not do.
  const refresh = []
  if (showStale) refresh.push({ kind: 'show', name, showId: show.showId })
  if (cache?.getById(seasonKey(show.showId, placed.season))?.stale) {
    refresh.push({ kind: 'season', showId: show.showId, season: placed.season })
  }

  return {
    metadata: normalize(show, placed, episode, item),
    error: null,
    fromCache: !!fromCache,
    matchScore: score,
    stale: refresh.length > 0,
    refresh,
  }
}

// Fetch again what `fetchMetadata` reported stale, and write it back under the
// key it was read from. A show is cached under the folder name that found it,
// not its own name, so writing it under `showName` would leave the stale entry
// in place and add one that no scan ever reads.
async function refresh(target, cache, { tmdbApiKey } = {}) {
  if (!tmdbApiKey || !target) return false
  if (target.kind === 'show') {
    const { show } = await fetchShow(target.showId, tmdbApiKey)
    if (!show) return false
    const previous = cache?.getBySearch(target.name, null)
    cache?.setBySearch(target.name, null, { metadata: show, matchScore: previous?.matchScore ?? 1 })
    return true
  }
  if (target.kind === 'season') {
    await throttle()
    const res = await getJson(url(`/tv/${encodeURIComponent(target.showId)}/season/${target.season}`, tmdbApiKey), { throttle })
    if (!res.data) return false
    cache?.setById(seasonKey(target.showId, target.season), { metadata: { episodes: normalizeEpisodes(res.data) } })
    return true
  }
  return false
}

// --- the edit drawer ------------------------------------------------------

async function searchTitleMulti(title, _narrow, { tmdbApiKey } = {}) {
  if (!tmdbApiKey) return { results: [], error: NO_KEY }
  await throttle()
  const res = await getJson(url('/search/tv', tmdbApiKey, { query: title, include_adult: 'false' }), { throttle })
  if (res.error) return { results: [], error: res.error }
  const results = (res.data?.results ?? [])
    .map(normalizeShow)
    .map(c => ({ ...c, title: c.showName, matchScore: scoreShow(title, c) }))
    .sort((a, b) => b.matchScore - a.matchScore)
  return { results, error: null }
}

async function fetchOneById(id, { tmdbApiKey } = {}) {
  const { show, error, notFound } = await fetchShow(id, tmdbApiKey)
  return show ? { metadata: { ...show, title: show.showName }, error: null } : { metadata: null, error: notFound ? null : error }
}

// --- the proposal ---------------------------------------------------------

function layoutValues(metadata, { keepTitle } = {}) {
  return {
    show: metadata.showName,
    year: metadata.showYear ?? null,
    season: metadata.season,
    // Rendered here rather than by the engine: one file may hold two episodes,
    // and a single padded number cannot say so.
    episode: episodeRange(metadata),
    title: keepTitle || metadata.title || null,
  }
}

// What a placement in doubt is worth at most: shown, and never a safe fix.
const UNSURE = 0.6

// Whether the title is the file's own for want of another, and may be what a release left
// in the name: "S01E05-GRP", "S01E05 GERMAN DL". One set apart by " - " was put there.
function leftover(item, metadata) {
  const own = metadata.title ? '' : parseEpisodeName(item.folderName).title
  if (!own) return false
  const words = own.split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s._]+')
  return !new RegExp(`[\\s._][-–—][\\s._]+${words}`, 'u').test(item.folderName)
}

function scoreConfidence(item, metadata, matchScore) {
  if (metadata.unsure) return Math.min(UNSURE, matchScore > 0 ? matchScore * 0.9 : 0.4)
  if (leftover(item, metadata)) return Math.min(UNSURE, scoreConfidence({ ...item, folderName: '' }, metadata, matchScore))
  // The season and episode came out of the file's own name and the show
  // matched: that is as certain as television gets.
  const stated = item.season != null && item.episodes?.length > 0
  if (stated && typeof matchScore === 'number') return Math.max(0, Math.min(1, matchScore))
  if (typeof matchScore === 'number' && matchScore > 0) return Math.max(0, Math.min(0.9, matchScore * 0.9))
  return 0.4
}

function buildProposal(item, metadata, libraryRoot, options = {}) {
  const pattern = options.pattern || DEFAULT_PATTERN
  // Neither is guessed at, and a name made without one would be some other episode's.
  const needed = new Set(parse(pattern).flat().map(node => node.name))
  if (['season', 'episode'].some(id => needed.has(id) && metadata[id] == null)) {
    throw new TemplateError('It takes both a season and an episode number to say where this goes.')
  }
  const segments = render(pattern, layoutValues(metadata, options), { tokens: TOKENS })

  // The last segment is the episode's name; the file keeps its own extension.
  if (segments.length > 0) {
    segments[segments.length - 1] += path.extname(item.folderName ?? '')
  }

  const proposedPath = [libraryRoot, ...segments].join(path.sep)
  return {
    ...item,
    metadata,
    proposedPath,
    confidence: scoreConfidence(item, metadata, options.matchScore),
    changed: proposedPath !== item.path,
  }
}

module.exports = {
  fetchMetadata, buildProposal, layoutValues, episodeRange, slugFor,
  normalizeShow, normalizeEpisodes, findShow, seasonEpisodes, fromAbsolute,
  scoreShow, searchTitleMulti, fetchOneById, refresh,
  MIN_AUTO_MATCH_SCORE, IMAGE_BASE, NO_KEY,
}
